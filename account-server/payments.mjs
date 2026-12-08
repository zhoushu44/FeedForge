import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

// Payments go through ZPAY (易支付 compatible). The merchant key never leaves the
// server: the browser only ever receives a gateway URL, and nothing is credited
// until a signed asynchronous notice arrives from the gateway.
const DEFAULT_GATEWAY = 'https://zpayz.cn';
const TYPES = new Set(['alipay', 'wxpay']);

const fen = value => Math.round(Number(value) * 100);
const yuan = value => (value / 100).toFixed(2);

export function openPayments({ store, pid, key, gateway = DEFAULT_GATEWAY, baseUrl, packs, fetchImpl = globalThis.fetch }) {
  const enabled = Boolean(pid && key && baseUrl);
  // 回调地址是由我们随下单一起发给网关的；也打出来，好和网关面板里配的那个对账。
  const notifyUrl = `${baseUrl}/api/pay/notify`;
  const returnUrl = `${baseUrl}/payment-done`;
  // 主动查询的频率闸：控制台每几秒轮询一次，别把网关打成 DDoS。
  const lastQuery = new Map();

  // 易支付 signing: drop sign/sign_type/empties, sort by name, join as k=v&, then
  // append the merchant key and take the lower-case MD5.
  function sign(params) {
    const line = Object.keys(params)
      .filter(name => name !== 'sign' && name !== 'sign_type' && params[name] != null && params[name] !== '')
      .sort()
      .map(name => `${name}=${params[name]}&`)
      .join('');
    return createHash('md5').update(line + key).digest('hex');
  }

  function verify(params) {
    const given = String(params.sign ?? '').toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(given)) return false;
    const expected = sign(params);
    return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(given, 'utf8'));
  }

  const fail = (status, message) => Object.assign(new Error(message), { status });
  const publicPacks = () => packs.map(pack => ({
    id: pack.id, name: pack.name, points: pack.points, price: yuan(pack.amount_fen), amount_fen: pack.amount_fen,
  }));
  // 主动查单：彩虹系易支付的标准接口。回调永远不来时，这是唯一能自己发现
  // 「用户其实已经付了」的路。任何异常都返回 null —— 查不到不代表没付，
  // 只代表这条兜底路走不通，绝不能因此判定失败或退点。
  async function queryOrder(outTradeNo) {
    if (!enabled) return null;
    const search = new URLSearchParams({ act: 'order', pid, key, out_trade_no: outTradeNo });
    try {
      const response = await fetchImpl(`${gateway}/api.php?${search}`, { redirect: 'error', signal: AbortSignal.timeout(8_000) });
      if (!response.ok) return null;
      const payload = await response.json();
      return Number(payload?.code) === 1 ? payload : null;
    } catch { return null; }
  }
  const paidRemote = payload => Number(payload?.status) === 1 || payload?.trade_status === 'TRADE_SUCCESS';

  return {
    enabled,
    // The cashier page and its QR images live on the gateway origin; the CSP
    // needs it explicitly because everything else is 'none'.
    origin: (() => { try { return new URL(gateway).origin; } catch { return null; } })(),
    packs: publicPacks,
    notify_url: notifyUrl,
    return_url: returnUrl,
    sign,
    verify,
    async create(user, input, clientip) {
      if (!enabled) throw fail(503, '支付未配置');
      const pack = packs.find(item => item.id === String(input.pack ?? ''));
      if (!pack) throw fail(404, '套餐不存在');
      const type = String(input.type ?? 'alipay');
      if (!TYPES.has(type)) throw fail(400, '不支持的支付方式');
      // 32 hex characters: the gateway limits out_trade_no to 32 and requires it
      // to be unique per attempt, so the order gets a fresh id per click.
      const outTradeNo = randomUUID().replace(/-/g, '');
      const order = store.createOrder(user, pack, outTradeNo);
      const params = {
        pid, type,
        out_trade_no: outTradeNo,
        notify_url: notifyUrl,
        return_url: returnUrl,
        name: `积分充值 ${pack.points} 点`,
        money: yuan(pack.amount_fen),
        clientip: clientip || '0.0.0.0',
        device: 'pc',
        param: pack.id,
      };
      const form = new URLSearchParams({ ...params, sign: sign(params), sign_type: 'MD5' });
      let payload;
      try {
        const response = await fetchImpl(`${gateway}/mapi.php`, { method: 'POST', body: form, signal: AbortSignal.timeout(15_000), redirect: 'error' });
        payload = await response.json();
      } catch (error) {
        throw fail(502, `支付网关连接失败：${error.message}`);
      }
      if (Number(payload?.code) !== 1) throw fail(502, `支付网关拒绝下单：${payload?.msg || '未知原因'}`);
      const url = payload.payurl || payload.qrcode || payload.payurl2;
      if (!url) throw fail(502, '支付网关没有返回支付地址');
      store.attachGateway(order.id, { trade_no: payload.trade_no ?? null, pay_type: type, pay_url: url });
      return { order_id: order.id, out_trade_no: outTradeNo, pay_url: url, qr_url: payload.qrcode || null,
        image_url: payload.img || null, money: params.money, points: pack.points, name: params.name };
    },
    // Called by the gateway, not by a browser: no session, no cookie.
    // 各家易支付的签名规范化差别极大（实测 zpayz 回调算出的 sign 与本地规则复现不出
    // 同一个值，而下单接口压根不校验签名），所以「本地验签失败」不能直接判假：
    // 再拿商户密钥向网关反查一次，只有网关确认「已支付 + 同一单号 + 同一金额」才结算。
    // 伪造者没有商户密钥，过不了这条反查；正常回调只要签名对就走快路径，不多绕一圈。
    async notify(params) {
      if (!enabled) throw fail(503, '支付未配置');
      // A wrong merchant id and a forged notice both fail the signature check, so
      // the cheap distinction is worth making: it is a configuration mistake, not
      // an attack, and the log should not send the operator hunting for a key.
      if (params.pid !== undefined && String(params.pid) !== String(pid)) throw fail(400, '商户号不匹配');
      const outTradeNo = String(params.out_trade_no ?? '');
      let verifiedBy = verify(params) ? 'sign' : null;
      if (!verifiedBy) {
        const remote = await queryOrder(outTradeNo);
        const confirmed = Boolean(remote) && paidRemote(remote)
          && String(remote.out_trade_no ?? '') === outTradeNo
          && remote.money !== undefined && remote.money !== '' && fen(remote.money) === fen(params.money);
        if (!confirmed) throw fail(400, '签名校验失败，网关查单也未确认');
        verifiedBy = 'query';
      }
      if (verifiedBy === 'sign' && params.trade_status !== 'TRADE_SUCCESS') throw fail(400, '交易未成功');
      const order = store.byTradeNo(outTradeNo);
      if (!order) throw fail(404, '订单不存在');
      if (fen(params.money) !== order.amount_fen) throw fail(400, '金额不一致');
      const settled = store.settleOrder(order.id, { trade_no: params.trade_no ?? null, pay_type: params.type ?? null });
      return { settled, order_id: order.id, user_id: order.user_id, points: order.points, verified_by: verifiedBy };
    },
    // 用户盯着支付浮层时，顺带自己问一次网关：异步通知丢了（面板回调地址没配、
    // 通知被拦、或者网关忽略了我们传的 notify_url）也能自动到账。查不到就原样
    // 返回待支付，绝不影响用户看到的任何状态。
    async status(user, orderId) {
      const id = String(orderId ?? '');
      const order = store.order(user, id);
      if (!order) throw fail(404, '订单不存在');
      if (order.status !== 'pending' || !order.request_id) return order;
      if (Date.now() - (lastQuery.get(order.request_id) ?? 0) < 12_000) return order;
      lastQuery.set(order.request_id, Date.now());
      const remote = await queryOrder(order.request_id);
      if (!remote || !paidRemote(remote)) return order;
      if (remote.money !== undefined && remote.money !== '' && fen(remote.money) !== order.amount_fen) {
        console.warn(`[pay/status] 主动查询金额不一致 out=${order.request_id} 订单=${order.amount_fen} 网关=${fen(remote.money)}`);
        return order;
      }
      store.settleOrder(order.id, { trade_no: remote.trade_no ?? null, pay_type: remote.type ?? null });
      console.log(`[pay/status] 主动查询结清 out=${order.request_id} order=${order.id} points=${order.points}`);
      return store.order(user, id) ?? order;
    },
  };
}
