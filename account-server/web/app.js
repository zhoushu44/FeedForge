const $ = id => document.getElementById(id);
const say = text => { $('status').textContent = text; };
const date = ms => new Date(ms).toLocaleString('zh-CN');
async function api(path, input) {
  const response = await fetch('/api/' + path, input === undefined ? {} : {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(input)});
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || '请求失败'), {status:response.status});
  return result;
}
let busy = false;
function run(fn) {
  return async () => {
    if (busy) return;
    busy = true;
    try { say(''); await fn(); } catch (e) { say(e.message); } finally { busy = false; }
  };
}
function fill(node, rows, render) {
  node.replaceChildren();
  if (!rows.length) rows = [null];
  for (const row of rows) {
    const li = document.createElement('li');
    if (row) render(li,row); else li.textContent = '暂无记录';
    node.append(li);
  }
}
function button(text, cb) {
  const b = document.createElement('button'); b.textContent = text; b.onclick = run(cb); return b;
}
const requestIds = new Map();
async function refresh() {
  const config = await api('billing/config');
  let me;
  try { me = await api('me'); } catch (e) { if (e.status !== 401) throw e; }
  $('auth').hidden = !!me;
  $('dashboard').hidden = !me;
  $('register').hidden = !config.allowRegistration;
  if (!me) return;
  $('adminLink').hidden = !me.admin;
  $('identity').textContent = me.account;
  $('balance').textContent = me.balance_points;
  $('billingNote').textContent = config.demo ? '本机演示：不收取任何费用，以下套餐仅用于测试。' : '在线充值暂未开通。';
  $('packs').replaceChildren(...config.packs.map(pack => button(`${pack.points} 积分 · ¥${(pack.amount_fen/100).toFixed(2)}（模拟）`, async () => {
    if (!requestIds.has(pack.id)) requestIds.set(pack.id,crypto.randomUUID());
    await api('billing/orders',{pack:pack.id,request_id:requestIds.get(pack.id)});
    requestIds.delete(pack.id);
    await refresh();
  })));
  const [orders,ledger] = await Promise.all([api('billing/orders'),api('billing/ledger')]);
  fill($('orders'),orders,(li,o) => {
    li.textContent = `${date(o.created)} · ${o.points} 积分 · ¥${(o.amount_fen/100).toFixed(2)} · ${o.status === 'credited' ? '已到账' : '待支付'} · ${o.id}`;
    if (config.demo && o.status === 'pending') li.append(button('模拟到账', async () => { await api(`billing/orders/${o.id}/demo-credit`,{}); await refresh(); say('测试积分已到账'); }));
  });
  fill($('ledger'),ledger,(li,l) => { li.textContent = `${date(l.created)} · ${l.delta > 0 ? '+' : ''}${l.delta} 积分 · ${l.source === 'adjustment' ? '管理员调账' : l.order_id}`; });
}
function credentials() { return Object.fromEntries(new FormData($('login'))); }
$('login').addEventListener('submit', event => { event.preventDefault(); run(async () => { await api('auth/login',credentials()); $('login').reset(); await refresh(); })(); });
$('register').onclick = run(async () => { if (!$('login').reportValidity()) return; await api('auth/register',credentials()); say('注册请求已处理，请点击登录'); });
$('refresh').onclick = run(refresh);
$('logout').onclick = run(async () => { await api('auth/logout',{}); requestIds.clear(); await refresh(); });
run(refresh)();
