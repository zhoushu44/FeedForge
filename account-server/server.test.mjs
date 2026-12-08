import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { makeServer } from './server.mjs';
import { openStore } from './store.mjs';

async function setup(t, demo, extra) {
  const dir = await mkdtemp(join(tmpdir(),'soutui-account-'));
  const dbPath = join(dir,'test.sqlite');
  const origin = 'http://127.0.0.1:8000';
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  // 'example.com' stands in for every address in this file, so the production
  // mailbox-domain list is switched off here, and the signup gift is off so the
  // balance arithmetic in these tests stays about the thing under test. Both
  // have their own tests.
  async function start() { server = makeServer({dbPath,origin,demo,allowedEmailDomains:'',signupBonusPoints:0,...(extra || {})}); server.listen(0,'127.0.0.1'); await once(server,'listening'); }
  await start();
  async function request(path, {cookie, authorization, data, noOrigin} = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (authorization) headers.Authorization = authorization;
    if (data !== undefined) { headers['Content-Type'] = 'application/json'; if (!noOrigin) headers.Origin = origin; }
    return fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:data === undefined ? 'GET' : 'POST',headers,body:data === undefined ? undefined : JSON.stringify(data)});
  }
  return {dbPath, request, restart:async () => {await new Promise(resolve=>server.close(resolve)); await start();}};
}
const pw = 'unit-test-passphrase';
async function login(request,login) {
  const r = await request('/api/auth/login',{data:{account:login,password:pw}});
  assert.equal(r.status,200);
  const raw = r.headers.get('set-cookie'); assert.match(raw,/HttpOnly; SameSite=Strict/);
  return raw.split(';')[0];
}

test('account isolation, duplicate settlement, restart persistence and logout', async t => {
  const {dbPath,request,restart} = await setup(t,true);
  // Accounts are seeded straight into the database: signing up now needs a mailed code.
  const seed = openStore(dbPath);
  for (const account of ['user-a@example.com','user-b@example.com']) assert.ok(await seed.register(account,pw));
  seed.close();
  const cookie = await login(request,'user-a@example.com');
  const other = await login(request,'user-b@example.com');
  assert.equal((await request('/api/me',{authorization:'Bearer '+cookie.split('=')[1]})).status,200);
  assert.equal((await request('/api/billing/orders',{cookie,data:{},noOrigin:true})).status,403);
  const data = {pack:'starter',request_id:randomUUID(),points:9999};
  const r = await request('/api/billing/orders',{cookie,data}); assert.equal(r.status,201);
  const order = await r.json(); assert.equal(order.points,500);
  const replay = await (await request('/api/billing/orders',{cookie,data})).json(); assert.equal(replay.id,order.id);
  const settle = `/api/billing/orders/${order.id}/demo-credit`;
  assert.equal((await request(settle,{cookie:other,data:{}})).status,404);
  const results = await Promise.all([request(settle,{cookie,data:{}}),request(settle,{cookie,data:{}})]);
  assert.ok(results.every(x=>x.status===200));
  await restart();
  assert.equal((await (await request('/api/me',{cookie})).json()).balance_points,500);
  assert.equal((await (await request('/api/billing/ledger',{cookie})).json()).length,1);
  assert.equal((await request('/api/auth/logout',{cookie,data:{}})).status,200);
  assert.equal((await request('/api/me',{cookie})).status,401);
});

test('production closes payment and public registration; admin and task events are scoped', async t => {
  const {dbPath,request} = await setup(t,false);
  const seed = openStore(dbPath);
  for (const account of ['admin','normal-user']) assert.ok(await seed.register(account,pw));
  seed.setAdmin('admin'); seed.close();
  const admin = await login(request,'admin');
  const cookie = await login(request,'normal-user');
  const authorization = 'Bearer '+cookie.split('=')[1];
  const me = await (await request('/api/me',{cookie})).json();
  assert.equal((await request('/api/auth/register',{data:{email:'new-user@example.com',password:pw,code:'000000'}})).status,403);
  assert.equal((await request('/api/billing/orders',{cookie,data:{}})).status,503);
  assert.equal((await request('/api/admin/users',{cookie})).status,403);
  assert.equal((await request('/api/admin/users',{cookie:admin})).status,200);
  const data = {user_id:me.id,delta:8,reason:'manual_credit',request_id:randomUUID()};
  for (let i=0;i<2;i++) assert.equal((await request('/api/admin/adjustments',{cookie:admin,data})).status,200);
  assert.equal((await (await request('/api/me',{cookie})).json()).balance_points,8);
  const debit = {...data,delta:-3,reason:'manual_debit',request_id:randomUUID()};
  assert.equal((await request('/api/admin/adjustments',{cookie:admin,data:debit})).status,200);
  assert.equal((await request('/api/admin/adjustments',{cookie:admin,data:{...debit,delta:-9,request_id:randomUUID()}})).status,409);
  const ledger = await (await request('/api/billing/ledger',{cookie})).json();
  assert.deepEqual(ledger.map(row=>row.delta).sort((a,b)=>a-b),[-3,8]);
  assert.equal((await (await request('/api/me',{cookie})).json()).balance_points,5);
  const log = {task_id:randomUUID(),event_id:randomUUID(),seq:0,kind:'video',status:'running'};
  assert.equal((await request('/api/tasks/events',{cookie,data:log})).status,401);
  assert.equal((await request('/api/tasks/events',{authorization,data:{...log,secret:'no'}})).status,400);
  const submitted = await request('/api/tasks/events',{authorization,data:log,noOrigin:true}); assert.equal(submitted.status,200);
  assert.equal((await (await request('/api/tasks/events',{authorization,data:log,noOrigin:true})).json()).duplicate,true);
  assert.equal((await (await request('/api/tasks',{cookie:admin})).json()).items.length,0);
  assert.equal((await (await request('/api/tasks',{cookie})).json()).items.length,1);
  const terminal = {...log,seq:1,event_id:randomUUID(),status:'succeeded'};
  assert.equal((await request('/api/tasks/events',{authorization,data:terminal,noOrigin:true})).status,200);
  const summaries = await (await request('/api/admin/tasks',{cookie:admin})).json();
  assert.equal(summaries.items.length,1);
  assert.equal(summaries.items[0].user_id,me.id);
  assert.equal(summaries.items[0].status,'succeeded');
  const details = await (await request(`/api/admin/tasks/${log.task_id}/events?user_id=${me.id}`,{cookie:admin})).json();
  assert.deepEqual(details.items.map(row=>row.status),['succeeded','running']);
  assert.equal((await request(`/api/tasks/${log.task_id}/events`,{cookie:admin})).status,404);
});

// ---------------------------------------------------------------------------
// E-mail codes and gateway settlements: the two paths where a mistake costs
// money or hands out an account, so they get their own end-to-end coverage.
async function bootMailServer(t, { payments = null, allowedEmailDomains = '', signupBonusPoints = 0 } = {}) {
  const { openVerifyCodes } = await import('./verify-code.mjs');
  const dir = await mkdtemp(join(tmpdir(),'soutui-mail-'));
  const dbPath = join(dir,'test.sqlite');
  const origin = 'http://127.0.0.1:8000';
  const store = openStore(dbPath);
  const verifyCodes = openVerifyCodes({ db: store.database(), keyFile: join(dir,'codes.key') });
  const sent = [];
  const mailer = { async send(message) { sent.push(message); } };
  const server = makeServer({ dbPath, store, origin, demo: true, mailer, verifyCodes, payments, allowedEmailDomains, signupBonusPoints });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = (path, data) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(data),
  });
  return { base, json, sent, store, origin };
}

test('registration needs the code that was mailed', async t => {
  const { base, json, sent } = await bootMailServer(t);
  const asked = await json('/api/auth/code', { email: 'buyer@example.com' });
  assert.equal(asked.status, 200);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /验证码/);
  const code = /(\d{6})/.exec(sent[0].text)?.[1];
  assert.match(code, /^\d{6}$/);

  // A wrong code never creates the account, and the address stays unregistered.
  const wrong = await json('/api/auth/register', { email: 'buyer@example.com', password: pw, code: code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 400);

  const created = await json('/api/auth/register', { email: 'buyer@example.com', password: pw, code });
  assert.equal(created.status, 201);
  const cookie = created.headers.get('set-cookie').split(';')[0];
  const me = await (await fetch(base + '/api/me', { headers: { Cookie: cookie } })).json();
  assert.equal(me.email, 'buyer@example.com');
  assert.equal(me.balance_points, 0);

  // The code is single use: replaying it fails the code check before the
  // duplicate-address check, so the answer cannot be used to probe addresses.
  const reuse = await json('/api/auth/register', { email: 'buyer@example.com', password: pw, code });
  assert.equal(reuse.status, 400);
  assert.equal((await json('/api/auth/register', { email: 'buyer@example.com', password: pw, code: '123456' })).status, 400);
  assert.equal((await json('/api/auth/code', { email: 'buyer@example.com' })).status, 409);
});

test('registration accepts only the configured mailbox domains', async t => {
  const { base, json, sent } = await bootMailServer(t, { allowedEmailDomains: 'qq.com,163.com,gmail.com' });
  const config = await (await fetch(base + '/api/billing/config')).json();
  assert.deepEqual(config.email_domains, ['qq.com', '163.com', 'gmail.com']);
  assert.match(config.email_domain_hint, /QQ 邮箱/);

  // Refused before the address is probed and before any mail goes out.
  const blocked = await json('/api/auth/code', { email: 'someone@outlook.com' });
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /QQ 邮箱/);
  assert.equal(sent.length, 0);

  // Suffix match: vip.qq.com belongs to qq.com, qq.com.evil.net does not.
  assert.equal((await json('/api/auth/code', { email: 'someone@vip.qq.com' })).status, 200);
  assert.equal(sent.length, 1);
  assert.equal((await json('/api/auth/code', { email: 'someone@qq.com.evil.net' })).status, 400);

  // The register step reads the same list, so no earlier code can outlive a change.
  assert.equal((await json('/api/auth/register', { email: 'someone@outlook.com', password: pw, code: '123456' })).status, 400);

  // A full-width @ pasted out of a phone mail client is normalised, not refused.
  assert.equal((await json('/api/auth/code', { email: 'someone＠163.com' })).status, 200);
});

test('self-registration credits the signup gift as points', async t => {
  const { signupGiftPoints } = await import('./pricing.mjs');
  // 7 天 × 每天 10 套 × 一套 9 张 × 每张 5 点。
  assert.equal(signupGiftPoints, 7 * 10 * 9 * 5);
  const { base, json, sent } = await bootMailServer(t, { signupBonusPoints: signupGiftPoints });
  assert.equal((await json('/api/auth/code', { email: 'gift@example.com' })).status, 200);
  const code = /(\d{6})/.exec(sent[0].text)?.[1];
  const created = await json('/api/auth/register', { email: 'gift@example.com', password: pw, code });
  assert.equal(created.status, 201);
  const cookie = created.headers.get('set-cookie').split(';')[0];
  const me = await (await fetch(base + '/api/me', { headers: { Cookie: cookie } })).json();
  assert.equal(me.balance_points, signupGiftPoints);
  // The gift is one adjustment row, so it shows up in the user's own 点数明细.
  const ledger = await (await fetch(base + '/api/billing/ledger', { headers: { Cookie: cookie } })).json();
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].source, 'adjustment');
  assert.equal(ledger[0].reason, 'promotion');
  assert.equal(ledger[0].delta, signupGiftPoints);
  // The pages read the amount and the "够几套" from here.
  const config = await (await fetch(base + '/api/billing/config')).json();
  assert.equal(config.signup_bonus_points, signupGiftPoints);
  assert.equal(config.signup_bonus_sets, 70);
  assert.equal(config.points_per_set, 45);
  // One gift per account: the same address cannot register twice.
  assert.equal((await json('/api/auth/code', { email: 'gift@example.com' })).status, 409);
});

test('a gateway notice must be signed, matched by amount, and credit only once', async t => {
  const { openPayments } = await import('./payments.mjs');
  const { packs } = await import('./store.mjs');
  const dir = await mkdtemp(join(tmpdir(),'soutui-pay-'));
  const dbPath = join(dir,'test.sqlite');
  const origin = 'http://127.0.0.1:8000';
  const store = openStore(dbPath);
  // 回调兜底会向网关反查，测试里用电表替身：不联网、可随时改「网关说付没付」。
  let remoteStatus = 0;
  let currentOut = '';
  const payments = openPayments({ store, packs, pid: '1001', key: 'test-key', baseUrl: origin,
    fetchImpl: async () => new Response(JSON.stringify({ code: 1, msg: '查询订单号成功！',
      status: remoteStatus, money: '5.00', out_trade_no: currentOut, trade_no: 'ZPAY-1', type: 'alipay' }),
    { status: 200, headers: { 'content-type': 'application/json' } }) });
  const server = makeServer({ dbPath, store, origin, demo: true, payments });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  await store.register('payer@example.com', pw);
  const login = await fetch(base + '/api/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ email: 'payer@example.com', password: pw }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const requestId = randomUUID();
  currentOut = requestId;
  const created = await fetch(base + '/api/billing/orders', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
    body: JSON.stringify({ pack: 'starter', request_id: requestId }) });
  assert.equal(created.status, 201);

  const notify = params => fetch(base + '/api/pay/notify', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params) });
  const notice = { pid: '1001', trade_no: 'ZPAY-1', out_trade_no: requestId, type: 'alipay',
    name: '积分充值 500 点', money: '5.00', trade_status: 'TRADE_SUCCESS' };

  // Unsigned, underpaid and correctly signed notices are all told apart.
  assert.equal((await notify({ ...notice, sign: 'deadbeef'.repeat(4), sign_type: 'MD5' })).status, 400);
  const cheap = { ...notice, money: '0.01' };
  assert.equal((await notify({ ...cheap, sign: payments.sign(cheap), sign_type: 'MD5' })).status, 400);

  const good = { ...notice, sign: payments.sign(notice), sign_type: 'MD5' };
  const first = await notify(good);
  assert.equal(first.status, 200);
  assert.equal(await first.text(), 'success');
  assert.equal(store.account(store.find('payer@example.com')).balance_points, 500);

  // A replayed notice is accepted (the gateway retries) but never credits twice.
  assert.equal(await (await notify(good)).text(), 'success');
  assert.equal(store.account(store.find('payer@example.com')).balance_points, 500);
  assert.equal(store.database().prepare('SELECT COUNT(*) AS n FROM ledger').get().n, 0 + 1);

  // 网关的签名规则和本地算法算不出同一个值时（线上实测就是这么丢的单），
  // 只要网关自己确认「这笔已支付 + 同单号 + 同金额」，照样结算。
  const requestId2 = randomUUID();
  currentOut = requestId2;
  const second = await fetch(base + '/api/billing/orders', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
    body: JSON.stringify({ pack: 'starter', request_id: requestId2 }) });
  assert.equal(second.status, 201);
  const forgedNotice = { ...notice, out_trade_no: requestId2, sign: 'deadbeef'.repeat(4), sign_type: 'MD5' };
  // 网关说这笔没付 → 仍然是 400，不能被伪造通知骗过去。
  assert.equal((await notify(forgedNotice)).status, 400);
  remoteStatus = 1;
  const healed = await notify(forgedNotice);
  assert.equal(healed.status, 200);
  assert.equal(await healed.text(), 'success');
  assert.equal(store.account(store.find('payer@example.com')).balance_points, 1000);
  assert.equal(store.database().prepare('SELECT COUNT(*) AS n FROM ledger').get().n, 2);
});


test('the plugin reports the shop it is driving and the admin list shows it', async t => {
  const {dbPath,request} = await setup(t,true);
  const seed = openStore(dbPath);
  assert.ok(await seed.register('shop-user@example.com',pw));
  assert.ok(await seed.register('admin-shop@example.com',pw));
  seed.setAdmin('admin-shop@example.com');
  seed.close();
  // The service worker posts this with a bearer token and no Origin header.
  const cookie = await login(request,'shop-user@example.com');
  const bearer = {authorization:'Bearer '+cookie.split('=')[1]};
  const bind = (data, headers = bearer) => request('/api/plugin/shops/bind',{data,...headers,noOrigin:true});

  assert.equal((await bind({shop_id:'123456789',shop_nick:'  搜推  旗舰店 '})).status,200);
  const admin = await login(request,'admin-shop@example.com');
  const users = await (await request('/api/admin/users',{cookie:admin})).json();
  const row = users.items.find(user => user.email === 'shop-user@example.com');
  assert.equal(row.shop_id,'123456789');
  assert.equal(row.shop_nick,'搜推 旗舰店');
  assert.ok(row.shop_bound_at > 0);

  // The shop is advisory: bad input is rejected and never unlinks the account.
  assert.equal((await bind({shop_id:'12'})).status,400);
  assert.equal((await bind({shop_id:'abc'})).status,400);
  assert.equal((await bind({})).status,400);
  assert.equal((await bind({shop_id:'987654321'},{})).status,401, 'binding needs a session');
  const after = await (await request('/api/admin/users',{cookie:admin})).json();
  assert.equal(after.items.find(user => user.email === 'shop-user@example.com').shop_id,'123456789');
});
