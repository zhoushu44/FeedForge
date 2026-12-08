// 控制台：账户余额、充值下单、订单记录与点数明细。
// 所有接口字段都用 textContent 写入，接口数据不会被当成 HTML 解析。
const POLL_INTERVAL = 3000;
const POLL_MAX = 100;
const CONTACT_EMAIL = '913812273@qq.com';

const state = {
  me: null,
  config: null,
  configError: '',
  orders: [],
  ledger: [],
  pack: null,
  payType: 'alipay',
  order: null,
};

const poll = { id: null, count: 0, timer: 0, active: false, busy: false };

const $ = id => document.getElementById(id);
const pad2 = value => String(value).padStart(2, '0');

function request(path, init) {
  const options = Object.assign({
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  }, init || {});
  return fetch(path, options);
}

async function api(path, init) {
  const response = await request(path, init);
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    const message = payload && typeof payload.error === 'string' && payload.error
      ? payload.error
      : `请求失败（${response.status}）`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function yuan(fen) {
  const value = Number(fen);
  return (Number.isFinite(value) ? value / 100 : 0).toFixed(2);
}

function packMoney(pack) {
  if (!pack) return '0.00';
  if (typeof pack.amount_fen === 'number') return yuan(pack.amount_fen);
  if (pack.price !== null && pack.price !== undefined && pack.price !== '') return String(pack.price);
  return '0.00';
}

function fmtTime(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function signed(delta) {
  const value = Number(delta) || 0;
  return `${value > 0 ? '+' : ''}${value}`;
}

function packList() {
  return state.config && Array.isArray(state.config.packs) ? state.config.packs : [];
}

function packName(id) {
  const pack = packList().find(item => String(item.id) === String(id));
  if (pack) return String(pack.name || pack.id);
  return id ? String(id) : '—';
}

function payName(type) {
  if (type === 'alipay') return '支付宝';
  if (type === 'wxpay') return '微信支付';
  return '—';
}

function say(node, text, tone) {
  if (!node) return;
  node.className = tone ? `notice ${tone}` : 'notice';
  node.textContent = text || '';
}

// 「在线充值暂未开通，请联系 xxx 手动充值」这类提示里的邮箱做成可点的邮件链接。
function contactNotice(node, tone, prefix, suffix) {
  if (!node) return;
  node.className = `notice ${tone}`;
  const link = document.createElement('a');
  link.href = `mailto:${CONTACT_EMAIL}`;
  link.textContent = CONTACT_EMAIL;
  node.replaceChildren(document.createTextNode(prefix), link, document.createTextNode(suffix));
}

function setPayStatus(text) {
  const node = $('pay-status');
  if (node) node.textContent = text || '';
}

function setPayBadge(text, done) {
  const badge = $('pay-badge');
  if (!badge) return;
  badge.textContent = text || '';
  badge.className = done ? 'tag tag-ok' : 'tag tag-dim';
}

// 支付浮层：下单成功后直接盖在当前视口上，不再需要往下翻页面找二维码。
let payReturnFocus = null;

function payModalOpen() {
  const panel = $('pay-panel');
  return !!panel && panel.hidden === false;
}

function openPayModal() {
  const panel = $('pay-panel');
  if (!panel) return;
  if (panel.hidden && document.activeElement instanceof HTMLElement) payReturnFocus = document.activeElement;
  panel.hidden = false;
  document.body.classList.add('modal-open');
  const close = $('pay-close');
  if (close) close.focus();
}

function closePayModal() {
  const panel = $('pay-panel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  document.body.classList.remove('modal-open');
  if (payReturnFocus && payReturnFocus.isConnected) payReturnFocus.focus();
  payReturnFocus = null;
}

// 网络层的中文兜底：fetch 抛出的英文原因不直接给用户看。
function errorText(error) {
  if (!error) return '未知错误';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return '请求超时，请稍后重试';
  if (error instanceof TypeError) return '网络异常，请检查连接后重试';
  return error.message || '请求失败';
}

// 只接受 http(s) 地址：接口返回的跳转地址一律先过这一道，避免 javascript: 之类被拼进链接。
function httpUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(String(value), window.location.origin);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch { return ''; }
}

function cell(text, className) {
  const td = document.createElement('td');
  if (className) td.className = className;
  td.textContent = text === null || text === undefined || text === '' ? '—' : String(text);
  return td;
}

/* ---------------- 账户 ---------------- */

function renderIdentity(me) {
  const email = me.email || '';
  const name = me.display_name || '';
  const navEmail = $('nav-email');
  if (navEmail) navEmail.textContent = email || name || '—';
  const heading = $('account-email');
  if (heading) heading.textContent = name && name !== email ? `${name} · ${email}` : (email || '—');

  if (me.admin && !$('nav-admin')) {
    const link = document.createElement('a');
    link.id = 'nav-admin';
    link.className = 'btn btn-ghost btn-sm';
    link.href = '/admin';
    link.textContent = '管理后台';
    const anchor = $('logout');
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(link, anchor);
  }
}

function renderAccount() {
  const me = state.me;
  if (!me) return;

  const unlimited = me.unlimited === true;
  const balance = $('balance');
  const unit = $('balance-unit');
  const points = me.balance_points;
  if (balance) balance.textContent = unlimited ? '不限量' : String(points === null || points === undefined ? '—' : points);
  if (unit) unit.textContent = unlimited ? '' : '点';
  // Points are the unit of account, yuan is what people understand: 1 点 = 0.01 元.
  const perYuan = Number(state.config?.points_per_yuan) || 100;
  const rules = state.config?.price_rules;

  const credited = state.orders.filter(order => order && order.status === 'credited').length;
  const parts = [];
  if (!unlimited && Number.isFinite(points)) parts.push(`折合 ¥${(points / perYuan).toFixed(2)}`);
  if (rules) parts.push(`主图 ${rules.image.points} 点/张（¥${rules.image.yuan}）、视频 ${rules.video.points} 点/秒（¥${rules.video.yuan}）`);
  if (state.orders.length) parts.push(`累计充值订单 ${state.orders.length} 笔（已到账 ${credited} 笔）`);
  else parts.push('还没有充值订单');

  const latest = state.ledger.length ? state.ledger[0] : null;
  if (latest) parts.push(`最近一次变动 ${fmtTime(latest.created)} · ${signed(latest.delta)} 点`);
  else parts.push('暂无点数变动');

  const meta = $('account-meta');
  if (meta) meta.textContent = parts.join(' · ');
}

/* ---------------- 充值 ---------------- */

function packCard(pack) {
  const id = String(pack.id);
  const card = document.createElement('div');
  card.className = 'price card';
  card.dataset.pack = id;

  const input = document.createElement('input');
  input.type = 'radio';
  input.name = 'pack';
  input.value = id;
  input.addEventListener('change', () => selectPack(id));

  const name = document.createElement('h3');
  name.textContent = String(pack.name || pack.id);

  const priceLine = document.createElement('p');
  priceLine.className = 'price-num';
  const symbol = document.createElement('small');
  symbol.textContent = '¥';
  const amount = document.createElement('span');
  amount.textContent = packMoney(pack);
  priceLine.append(symbol, amount);

  const points = document.createElement('p');
  points.className = 'muted small';
  const rules = state.config?.price_rules;
  points.textContent = rules && Number.isInteger(pack.points)
    ? `${pack.points} 点 · 约 ${Math.floor(pack.points / rules.image.points)} 张主图 / ${Math.floor(pack.points / rules.video.points)} 秒视频`
    : `${pack.points} 点`;

  card.append(input, name, priceLine, points);
  // 整张卡都能点选，键盘仍走原生 radio。
  card.addEventListener('click', () => selectPack(id));
  return card;
}

function selectPack(id) {
  state.pack = id;
  syncPackSelection();
}

function syncPackSelection() {
  const grid = $('packs');
  if (!grid) return;
  for (const card of grid.querySelectorAll('[data-pack]')) {
    const selected = card.dataset.pack === String(state.pack);
    card.classList.toggle('is-featured', selected);
    const input = card.querySelector('input[name="pack"]');
    if (input) input.checked = selected;
    const badge = card.querySelector('.price-badge');
    if (selected && !badge) {
      const mark = document.createElement('span');
      mark.className = 'price-badge';
      mark.textContent = '已选择';
      card.append(mark);
    } else if (!selected && badge) {
      badge.remove();
    }
  }
  updatePayHint();
}

function updatePayHint() {
  const hint = $('pay-hint');
  if (!hint) return;
  const pack = packList().find(item => String(item.id) === String(state.pack));
  hint.textContent = pack ? `已选 ${pack.name || pack.id} · ${pack.points} 点 · ¥${packMoney(pack)}` : '请选择套餐';
}

function renderRecharge() {
  const config = state.config || {};
  const enabled = config.pay_enabled === true;
  const packs = packList();
  const grid = $('packs');
  const submit = $('pay-submit');

  if (!enabled) {
    if (grid) grid.replaceChildren();
    const title = $('paytypes-title');
    if (title) title.hidden = true;
    const types = $('paytypes');
    if (types) types.replaceChildren();
    if (submit) submit.disabled = true;
    const hint = $('pay-hint');
    if (hint) hint.textContent = '';
    if (state.configError) say($('recharge-notice'), `充值信息加载失败：${state.configError}，请稍后刷新页面`, 'error');
    else contactNotice($('recharge-notice'), 'info', '在线充值暂未开通，请联系 ', ' 手动充值');
    return;
  }

  if (!packs.length) {
    if (grid) grid.replaceChildren();
    if (submit) submit.disabled = true;
    const hint = $('pay-hint');
    if (hint) hint.textContent = '';
    say($('recharge-notice'), '暂无可购买的套餐，请稍后刷新页面', 'info');
    return;
  }

  if (!packs.some(pack => String(pack.id) === String(state.pack))) state.pack = String(packs[0].id);
  if (grid) grid.replaceChildren(...packs.map(packCard));
  if (submit) submit.disabled = false;
  syncPackSelection();
}

/* ---------------- 支付 ---------------- */

function showPayPanel(order) {
  const panel = $('pay-panel');
  const summary = $('pay-summary');
  const qr = $('pay-qr');
  if (!panel || !qr) return;

  if (summary) {
    const money = order.money ? String(order.money) : yuan(order.amount_fen);
    const points = order.points === null || order.points === undefined ? '' : ` · ${order.points} 点`;
    summary.textContent = `${order.name || '积分充值'} · ¥${money}${points}`;
  }

  qr.replaceChildren();
  const imageUrl = httpUrl(order.image_url);
  const qrUrl = httpUrl(order.qr_url);
  const payUrl = httpUrl(order.pay_url);

  if (imageUrl) {
    const image = document.createElement('img');
    image.src = imageUrl;
    image.alt = '支付二维码';
    image.setAttribute('width', '200');
    image.addEventListener('error', () => {
      qr.replaceChildren(qrFallback(qrUrl, payUrl));
    });
    qr.append(image);
  } else if (qrUrl || payUrl) {
    qr.append(qrFallback(qrUrl, payUrl));
  } else {
    const tip = document.createElement('p');
    tip.className = 'muted';
    tip.textContent = '没有取到支付地址，请点「在收银台打开」重试';
    qr.append(tip);
  }

  // 上一单成功过的话，标题、状态和「手动刷新」都还是「已到账」状态，下单前先复位。
  const title = $('pay-title');
  if (title) title.textContent = '扫码支付';
  const check = $('pay-check');
  if (check) check.disabled = false;
  // 商户单号露出来：付了款没到账时，用户把这一串报给客服，后台按单号就能搜到。
  const orderNo = $('pay-order-no');
  if (orderNo) {
    const number = order.out_trade_no || order.order_id || '';
    orderNo.textContent = number ? `商户单号 ${number}（付了款没到账时把它发给客服）` : '';
  }
  setPayBadge('待支付', false);
  openPayModal();
}

function qrFallback(qrUrl, payUrl) {
  const wrap = document.createElement('div');
  wrap.className = 'stack';

  const tip = document.createElement('p');
  tip.className = 'muted';
  tip.textContent = '请在手机上打开下方链接完成支付';
  wrap.append(tip);

  const target = qrUrl || payUrl;
  if (target) {
    const link = document.createElement('a');
    link.href = target;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = target;
    wrap.append(link);
  }

  return wrap;
}

async function createOrder() {
  if (!state.config || state.config.pay_enabled !== true) {
    contactNotice($('recharge-notice'), 'info', '在线充值暂未开通，请联系 ', ' 手动充值');
    return;
  }
  if (!state.pack) {
    say($('recharge-notice'), '请先选择充值套餐', 'error');
    return;
  }

  const submit = $('pay-submit');
  if (submit) {
    submit.disabled = true;
    submit.textContent = '正在下单…';
  }
  say($('recharge-notice'), '', 'info');

  try {
    const result = await api('/api/pay/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pack: state.pack, type: state.payType }),
    });
    state.order = result;
    showPayPanel(result);
    beginPolling(result.order_id);
  } catch (error) {
    // 网关的原文（例如余额不足）原样展示，不做改写。
    say($('recharge-notice'), errorText(error), 'error');
  } finally {
    if (submit) {
      submit.disabled = false;
      submit.textContent = '立即支付';
    }
  }
}

function beginPolling(orderId) {
  poll.id = orderId;
  poll.count = 0;
  poll.active = true;
  poll.busy = false;
  clearTimeout(poll.timer);
  poll.timer = 0;

  const check = $('pay-check');
  if (check) check.disabled = false;

  if (document.hidden) {
    setPayStatus('页面在后台，自动检查已暂停');
    return;
  }
  setPayStatus('正在确认支付结果，每 3 秒检查一次');
  poll.timer = setTimeout(pollTick, POLL_INTERVAL);
}

function stopPolling(message) {
  poll.active = false;
  clearTimeout(poll.timer);
  poll.timer = 0;
  if (message) setPayStatus(message);
}

async function pollTick() {
  poll.timer = 0;
  if (!poll.active) return;
  if (document.hidden) {
    setPayStatus('页面在后台，自动检查已暂停');
    return;
  }
  if (poll.count >= POLL_MAX) {
    stopPolling('自动检查已停止，可点「手动刷新」再查一次');
    return;
  }
  poll.count += 1;
  await checkOnce(false);
  if (poll.active) {
    clearTimeout(poll.timer);
    poll.timer = setTimeout(pollTick, POLL_INTERVAL);
  }
}

async function checkOnce(manual) {
  if (!poll.id || poll.busy) return;
  poll.busy = true;
  if (manual) setPayStatus('正在检查支付状态…');
  try {
    const order = await api(`/api/pay/status?id=${encodeURIComponent(poll.id)}`);
    if (order && order.status === 'credited') {
      await onCredited(order);
      return;
    }
    setPayStatus(manual ? '还没收到到账通知，稍后再试' : `已检查 ${poll.count} 次，仍在等待支付结果`);
  } catch (error) {
    setPayStatus(`检查支付状态失败：${errorText(error)}`);
  } finally {
    poll.busy = false;
  }
}

async function onCredited(order) {
  stopPolling('支付成功，点数已到账');
  setPayBadge('已到账', true);
  const payTitle = $('pay-title');
  if (payTitle) payTitle.textContent = '支付成功';
  const check = $('pay-check');
  if (check) check.disabled = true;
  say($('recharge-notice'), `支付成功，${order && order.points ? order.points + ' 点' : '点数'}已到账`, 'ok');

  // 二维码已经没用了，就地换成到账标签，避免用户重复扫码。
  const qr = $('pay-qr');
  if (qr) {
    qr.replaceChildren();
    const done = document.createElement('span');
    done.className = 'tag tag-ok';
    done.textContent = '支付成功，点数已到账';
    qr.append(done);
  }

  try {
    const me = await getMe();
    if (me) {
      state.me = me;
      renderIdentity(me);
    }
    await loadTables();
    renderAccount();
  } catch (error) {
    say($('account-notice'), `账户数据刷新失败：${errorText(error)}`, 'error');
  }
}

/* ---------------- 订单与明细 ---------------- */

function orderRow(order) {
  const tr = document.createElement('tr');
  tr.append(cell(fmtTime(order.created)));
  tr.append(cell(packName(order.pack)));
  tr.append(cell(`¥${yuan(order.amount_fen)}`, 'num'));
  tr.append(cell(order.points, 'num'));

  const status = document.createElement('td');
  const tag = document.createElement('span');
  const credited = order.status === 'credited';
  tag.className = credited ? 'tag tag-ok' : 'tag tag-dim';
  tag.textContent = credited ? '已到账' : '待支付';
  status.append(tag);
  tr.append(status);

  tr.append(cell(payName(order.pay_type)));
  return tr;
}

function renderOrders() {
  const body = $('orders-body');
  const table = $('orders-table');
  const empty = $('orders-empty');
  if (!body) return;

  body.replaceChildren(...state.orders.map(orderRow));

  const has = state.orders.length > 0;
  if (table) table.hidden = !has;
  if (empty) {
    empty.hidden = has;
    empty.textContent = has ? '' : '还没有充值记录';
  }
}

function deltaCell(delta) {
  const td = document.createElement('td');
  td.className = 'num';
  const value = Number(delta) || 0;
  const span = document.createElement('span');
  span.className = value > 0 ? 'delta-pos' : value < 0 ? 'delta-neg' : '';
  span.textContent = signed(value);
  td.append(span);
  return td;
}

// 调账原因码只在服务端和后台用，用户看到的是中文。注册礼也走同一张调账表
// （reason=promotion），所以来源要单独标出来，别把送的记成「管理员调整」。
const reasonLabels = { manual_credit:'人工加点', manual_debit:'人工扣点', correction:'纠错', support:'客服处理', promotion:'活动赠送' };
function ledgerSource(entry) {
  if (entry.source !== 'adjustment') return '充值';
  return entry.reason === 'promotion' ? '注册赠送' : '管理员调整';
}

function ledgerRow(entry) {
  const tr = document.createElement('tr');
  tr.append(cell(fmtTime(entry.created)));
  tr.append(cell(ledgerSource(entry)));
  tr.append(deltaCell(entry.delta));
  tr.append(cell(entry.reason ? (reasonLabels[entry.reason] || entry.reason) : '—'));
  return tr;
}

function renderLedger() {
  const body = $('ledger-body');
  const table = $('ledger-table');
  const empty = $('ledger-empty');
  if (!body) return;

  body.replaceChildren(...state.ledger.map(ledgerRow));

  const has = state.ledger.length > 0;
  if (table) table.hidden = !has;
  if (empty) {
    empty.hidden = has;
    empty.textContent = has ? '' : '还没有点数变动';
  }
}

/* ---------------- 数据加载 ---------------- */

async function getMe() {
  const response = await request('/api/me');
  if (response.status === 401) {
    stopPolling();
    location.replace('/login');
    return null;
  }
  if (!response.ok) throw new Error(`服务器返回 ${response.status}`);
  return response.json();
}

async function loadConfig() {
  try {
    const config = await api('/api/billing/config');
    state.config = config && typeof config === 'object' ? config : null;
    state.configError = '';
  } catch (error) {
    state.config = null;
    state.configError = errorText(error);
  }
}

async function loadTables() {
  const [orders, ledger] = await Promise.allSettled([
    api('/api/billing/orders'),
    api('/api/billing/ledger'),
  ]);

  if (orders.status === 'fulfilled' && Array.isArray(orders.value)) state.orders = orders.value;
  else if (orders.status === 'rejected') say($('account-notice'), `订单记录加载失败：${errorText(orders.reason)}`, 'error');

  if (ledger.status === 'fulfilled' && Array.isArray(ledger.value)) state.ledger = ledger.value;
  else if (ledger.status === 'rejected') say($('account-notice'), `点数明细加载失败：${errorText(ledger.reason)}`, 'error');

  renderOrders();
  renderLedger();
}

/* ---------------- 事件 ---------------- */

function bindEvents() {
  const logout = $('logout');
  if (logout) {
    logout.addEventListener('click', async () => {
      logout.disabled = true;
      try {
        await api('/api/auth/logout', { method: 'POST' });
      } catch (error) {
        say($('account-notice'), `退出登录失败：${errorText(error)}`, 'error');
        logout.disabled = false;
        return;
      }
      stopPolling();
      location.replace('/login');
    });
  }

  for (const input of document.querySelectorAll('input[name="paytype"]')) {
    input.addEventListener('change', () => {
      if (input.checked) state.payType = input.value;
    });
  }

  const submit = $('pay-submit');
  if (submit) submit.addEventListener('click', () => { createOrder(); });

  const close = $('pay-close');
  if (close) close.addEventListener('click', closePayModal);

  for (const backdrop of document.querySelectorAll('[data-modal-close]')) {
    backdrop.addEventListener('click', () => {
      if (backdrop.getAttribute('data-modal-close') === 'pay-panel') closePayModal();
    });
  }

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !payModalOpen()) return;
    event.preventDefault();
    closePayModal();
  });

  const openButton = $('pay-open');
  if (openButton) {
    openButton.addEventListener('click', () => {
      const url = httpUrl(state.order && state.order.pay_url);
      if (!url) {
        say($('recharge-notice'), '还没有可用的收银台地址，请先点「立即支付」下单', 'error');
        return;
      }
      window.open(url, '_blank', 'noopener');
    });
  }

  const check = $('pay-check');
  if (check) {
    check.addEventListener('click', async () => {
      if (!poll.id) {
        say($('recharge-notice'), '请先下单，再检查支付状态', 'info');
        return;
      }
      await checkOnce(true);
    });
  }

  // 页面不可见时暂停轮询，回到前台继续。
  document.addEventListener('visibilitychange', () => {
    if (!poll.active) return;
    clearTimeout(poll.timer);
    poll.timer = 0;
    if (document.hidden) {
      setPayStatus('页面在后台，自动检查已暂停');
      return;
    }
    setPayStatus('已恢复自动检查');
    poll.timer = setTimeout(pollTick, POLL_INTERVAL);
  });

  // 页面离开（含进 bfcache）时清掉定时器，避免轮询在后台空转。
  window.addEventListener('pagehide', () => {
    clearTimeout(poll.timer);
    poll.timer = 0;
  });

  // 从 bfcache 回来时接着检查，不必重新下单。
  window.addEventListener('pageshow', event => {
    if (!event.persisted || !poll.active || document.hidden) return;
    clearTimeout(poll.timer);
    poll.timer = setTimeout(pollTick, POLL_INTERVAL);
  });
}

/* ---------------- 启动 ---------------- */

// 首页价格卡的「购买」带 ?pack=starter 之类过来，落地就把那档预选好。
function packFromQuery() {
  const want = new URLSearchParams(location.search).get('pack');
  if (!want) return null;
  return packList().some(pack => String(pack.id) === String(want)) ? String(want) : null;
}

// 插件的「去充值」打的是 /#recharge，首页会转到 /console#recharge；
// 内容都是异步渲染的，锚点原生跳转常常落空，这里补一次滚动。
function scrollToRechargeIfAsked() {
  if (location.hash !== '#recharge') return;
  const target = $('recharge');
  if (target) target.scrollIntoView({ block: 'start' });
}

async function boot() {
  const year = $('year');
  if (year) year.textContent = String(new Date().getFullYear());

  bindEvents();

  let me = null;
  try {
    me = await getMe();
  } catch (error) {
    say($('account-notice'), `账户信息加载失败：${errorText(error)}`, 'error');
    say($('recharge-notice'), '账户信息加载失败，暂时无法充值，请稍后刷新页面', 'error');
    const meta = $('account-meta');
    if (meta) meta.textContent = '—';
    return;
  }
  if (!me) return;

  state.me = me;
  renderIdentity(me);

  await loadConfig();
  const deepPack = packFromQuery();
  if (deepPack) state.pack = deepPack;
  renderRecharge();
  await loadTables();
  renderAccount();
  scrollToRechargeIfAsked();
}

boot();
