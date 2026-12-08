'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8');
const origin = 'https://account.example:8443';
const extension = 'chrome-extension://test-extension/';
const signedInCookie = { value: 'test-session', domain: 'account.example', path: '/', hostOnly: true, httpOnly: true, secure: true };
const account = { id: 24, display_name: 'Demo', account: 'demo', balance_points: 0, unlimited: false, admin: true, token: 'do not expose' };

function setup({ configured = origin, cookie = signedInCookie, response, routes = {}, storage: initial = {} } = {}) {
  let handler;
  const requests = [];
  const tabs = [];
  const lookups = [];
  const reads = [];
  const state = { cookie };
  const stored = { ...initial };
  const routeOf = url => String(url).slice(String(configured || '').length);
  const respond = async (url, options) => {
    if (response) return response(url, options);
    const script = routes[routeOf(url)];
    if (script) return script(url, options);
    return { ok: true, json: async () => account };
  };
  const context = vm.createContext({
    URL, AbortController, AbortSignal, setTimeout, clearTimeout, crypto: { randomUUID },
    fetch: async (url, options) => { requests.push({ url, options }); return respond(url, options); },
    chrome: {
      cookies: { get: async input => { lookups.push(input); return state.cookie; } },
      storage: {
        local: {
          get: async key => {
            reads.push(key);
            if (typeof key === 'string') return key in stored ? { [key]: stored[key] } : {};
            if (Array.isArray(key)) {
              const out = {};
              for (const one of key) if (one in stored) out[one] = stored[one];
              return out;
            }
            return { ...stored };
          },
          set: async values => { Object.assign(stored, JSON.parse(JSON.stringify(values))); },
          remove: async key => { for (const one of [].concat(key)) delete stored[one]; }
        }
      },
      runtime: { id: 'test-extension', getURL: name => extension + name, onMessage: { addListener: listener => { handler = listener; } } },
      tabs: { create: async input => { tabs.push(input); } }
    }
  });
  vm.runInContext(read('account_service_config.js'), context);
  context.SoutuiAccountOrigin = configured;
  vm.runInContext(read('account_service_bg.js'), context);
  const invoke = (type, url = extension + 'options.html#account', extra = {}, id = 'test-extension') => new Promise(resolve => {
    if (handler?.({ type, ...extra }, { id, url }, resolve) !== true) resolve(undefined);
  });
  return { context, invoke, requests, tabs, lookups, reads, storage: stored, state };
}
const plain = value => JSON.parse(JSON.stringify(value));

test('blank or malformed service origin is inert; HTTP only works on loopback', () => {
  for (const configured of ['', 'http://account.example', 'https://account.example/path', 'https://u:p@account.example', 'https://account.example?', 'https://account.example\\abc', '//account.example']) {
    const { context, requests } = setup({ configured });
    assert.equal(context.soutuiAccountOrigin(), '');
    assert.equal(context.SoutuiAccountTelemetry, undefined);
    assert.deepEqual(requests, []);
  }
  const { context } = setup({ configured: 'http://127.0.0.1:8015/' });
  assert.equal(context.soutuiAccountOrigin(), 'http://127.0.0.1:8015');
});

test('trusted panels get a minimal account projection; requests and personal center never use message URLs', async () => {
  const { invoke, requests, tabs, lookups } = setup();
  assert.equal(await invoke('SOUTUI_ACCOUNT_ME', 'https://qn.taobao.com/'), undefined);
  assert.equal(await invoke('SOUTUI_ACCOUNT_ME', extension + 'options.html', {}, 'different-extension'), undefined);
  assert.equal(await invoke('SOUTUI_ACCOUNT_OPEN', extension + 'arbitrary.html'), undefined);
  assert.equal(await invoke('SOUTUI_ACCOUNT_TASK_EVENT'), undefined);
  assert.equal(requests.length, 0);
  const result = await invoke('SOUTUI_ACCOUNT_ME', extension + 'popup.html', { url: 'https://other.example/' });
  assert.deepEqual(plain(result), { ok: true, account: 'demo', displayName: 'Demo', balance: 0, unlimited: false });
  assert.deepEqual(plain(lookups), [{ url: origin + '/', name: 'soutui_account_session' }]);
  assert.equal(requests[0].url, origin + '/api/me');
  const { options } = requests[0];
  assert.equal(options.method, 'GET');
  assert.deepEqual(plain(options.headers), { Authorization: 'Bearer test-session' });
  assert.equal(options.redirect, 'error');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.cache, 'no-store');
  assert.equal((await invoke('SOUTUI_ACCOUNT_OPEN', extension + 'options.html', { path: '//other.example/' })).ok, true);
  assert.deepEqual(plain(tabs), [{ url: origin + '/', active: true }]);
});

test('cookie absence, scope or attributes and unauthorized responses are signed out', async () => {
  for (const cookie of [null, { ...signedInCookie, domain: '.example', hostOnly: false }, { ...signedInCookie, domain: 'other.example' }, { ...signedInCookie, path: '/api' }, { ...signedInCookie, secure: false }, { ...signedInCookie, httpOnly: false }]) {
    const { invoke, requests } = setup({ cookie });
    assert.equal((await invoke('SOUTUI_ACCOUNT_ME')).code, 'NO_TOKEN');
    assert.equal(requests.length, 0);
  }
  const expired = setup({ response: () => ({ status: 401, ok: false }) });
  assert.equal((await expired.invoke('SOUTUI_ACCOUNT_ME')).code, 'NO_TOKEN');
  const unavailable = setup({ response: () => { throw Error('detailed internal error'); } });
  assert.deepEqual(plain(await unavailable.invoke('SOUTUI_ACCOUNT_ME')), { ok: false, code: 'ACCOUNT_SERVICE_UNAVAILABLE' });
});

test('video telemetry is ordered, has opaque identifiers and no arbitrary fields, and only finishes once', async () => {
  const { context, requests } = setup();
  const finish = context.SoutuiAccountTelemetry.startVideoBatch();
  assert.equal(finish('raw details not allowed'), undefined);
  await finish('succeeded');
  await finish('failed');
  assert.equal(requests.length, 2);
  const bodies = requests.map(({ url, options }) => {
    assert.equal(url, origin + '/api/tasks/events');
    assert.equal(options.method, 'POST');
    assert.deepEqual(plain(options.headers), { Authorization: 'Bearer test-session', 'Content-Type': 'application/json' });
    const body = JSON.parse(options.body);
    assert.deepEqual(Object.keys(body).sort(), ['event_id', 'kind', 'seq', 'status', 'task_id']);
    for (const id of [body.task_id, body.event_id]) assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(body.kind, 'video');
    return body;
  });
  assert.equal(bodies[0].task_id, bodies[1].task_id);
  assert.notEqual(bodies[0].event_id, bodies[1].event_id);
  assert.deepEqual(bodies.map(({seq, status}) => [seq, status]), [[0, 'running'], [1, 'succeeded']]);
});

test('video telemetry suppresses terminal reporting after login change or unsuccessful start', async () => {
  let acknowledge;
  const switched = setup({ response: () => new Promise(resolve => { acknowledge = resolve; }) });
  const terminal = switched.context.SoutuiAccountTelemetry.startVideoBatch()('cancelled');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(switched.requests.length, 1);
  switched.state.cookie = { ...signedInCookie, value: 'switched-session' };
  acknowledge({ ok: true });
  await terminal;
  assert.equal(switched.requests.length, 1);

  const lost = setup({ response: () => { throw Error('offline'); } });
  await lost.context.SoutuiAccountTelemetry.startVideoBatch()('failed');
  assert.equal(lost.requests.length, 1);
});

/* ------------------------------ 邮箱登录 / 注册 ------------------------------ */

const TOKEN = 'A'.repeat(43);
const password = 'hunter2hunter2';
const authOk = token => () => ({ ok: true, status: 200, json: async () => ({ ok: true, token }) });

test('signing in stores the token in extension storage and never echoes the password', async () => {
  const token = 'B'.repeat(43);
  const { invoke, requests, storage, lookups } = setup({
    cookie: null,
    routes: { '/api/auth/login': authOk(token) }
  });
  const result = await invoke('SOUTUI_ACCOUNT_LOGIN', extension + 'options.html', { email: '  a@b.com ', password, role: 'admin', token: 'injected' });
  assert.deepEqual(plain(result), { ok: true });
  assert.equal(storage.soutuiAccountSession, token);
  assert.deepEqual(lookups, [], 'a fresh sign-in is not a cookie lookup');
  assert.equal(JSON.stringify(result).includes(password), false, 'the response never carries the password');
  assert.equal(JSON.stringify(storage).includes(password), false, 'the password never reaches storage');
  assert.equal(requests.length, 1);
  const [{ url, options }] = requests;
  assert.equal(url, origin + '/api/auth/login');
  assert.equal(options.method, 'POST');
  assert.deepEqual(plain(JSON.parse(options.body)), { email: 'a@b.com', password }, 'only whitelisted fields are forwarded');
  assert.deepEqual(plain(options.headers), { 'Content-Type': 'application/json' });
  assert.equal(options.credentials, 'omit');
  assert.equal(options.cache, 'no-store');
  assert.equal(options.redirect, 'error');
});

test('a rejected sign-in keeps the server wording and writes nothing', async () => {
  const rejected = setup({
    cookie: null,
    routes: { '/api/auth/login': () => ({ ok: false, status: 401, json: async () => ({ error: '邮箱或密码错误' }) }) }
  });
  const result = await rejected.invoke('SOUTUI_ACCOUNT_LOGIN', extension + 'popup.html', { email: 'a@b.com', password });
  assert.equal(result.ok, false);
  assert.equal(result.error, '邮箱或密码错误');
  assert.equal('soutuiAccountSession' in rejected.storage, false);
  assert.equal(rejected.requests.length, 1);

  // No parsable body: the fixed Chinese fallback still says the same thing.
  const silent = setup({
    cookie: null,
    routes: { '/api/auth/login': () => ({ ok: false, status: 401, json: async () => { throw Error('no body'); } }) }
  });
  assert.equal((await silent.invoke('SOUTUI_ACCOUNT_LOGIN', extension + 'options.html', { email: 'a@b.com', password })).error, '邮箱或密码错误');
  assert.equal('soutuiAccountSession' in silent.storage, false);

  // A rejected token shape is never persisted.
  const shapeless = setup({ cookie: null, routes: { '/api/auth/login': authOk('too short') } });
  assert.equal((await shapeless.invoke('SOUTUI_ACCOUNT_LOGIN', extension + 'options.html', { email: 'a@b.com', password })).code, 'ACCOUNT_SERVICE_UNAVAILABLE');
  assert.equal('soutuiAccountSession' in shapeless.storage, false);
});

test('a stored token is used before the cookie, so the cookie is not consulted', async () => {
  const { invoke, requests, lookups, reads } = setup({ storage: { soutuiAccountSession: TOKEN } });
  const result = await invoke('SOUTUI_ACCOUNT_ME');
  assert.equal(result.ok, true);
  assert.deepEqual(plain(lookups), [], 'the cookie must not be read once a token is stored');
  assert.equal(reads.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, origin + '/api/me');
  assert.deepEqual(plain(requests[0].options.headers), { Authorization: 'Bearer ' + TOKEN });
});

test('an expired session clears the stored token and tells the panel to sign in again', async () => {
  const { invoke, storage } = setup({
    storage: { soutuiAccountSession: TOKEN },
    response: () => ({ ok: false, status: 401, json: async () => ({ error: 'expired' }) })
  });
  const result = await invoke('SOUTUI_ACCOUNT_ME');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NO_TOKEN');
  assert.equal(result.expired, true);
  assert.equal(result.message, '登录已过期，请重新登录');
  assert.equal('soutuiAccountSession' in storage, false);

  // The same 401 on a capability lookup must clear it too.
  const capabilities = setup({
    storage: { soutuiAccountSession: TOKEN },
    response: () => ({ ok: false, status: 401, json: async () => ({}) })
  });
  assert.equal((await capabilities.invoke('SOUTUI_ACCOUNT_CAPABILITIES')).code, 'NO_TOKEN');
  assert.equal('soutuiAccountSession' in capabilities.storage, false);
});

test('sending a verification code passes the server cooldown through', async () => {
  const { invoke, requests } = setup({
    routes: {
      '/api/auth/code': () => ({ ok: true, status: 200, json: async () => ({ ok: true, cooldown: 45, expires_in: 600 }) })
    }
  });
  const result = await invoke('SOUTUI_ACCOUNT_CODE', extension + 'options.html', { email: 'a@b.com' });
  assert.deepEqual(plain(result), { ok: true, cooldown: 45, expiresIn: 600 });
  assert.deepEqual(plain(JSON.parse(requests[0].options.body)), { email: 'a@b.com' });

  const defaults = setup({ routes: { '/api/auth/code': () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) } });
  assert.deepEqual(plain(await defaults.invoke('SOUTUI_ACCOUNT_CODE', extension + 'options.html', { email: 'a@b.com' })), { ok: true, cooldown: 60, expiresIn: 600 });

  const taken = setup({
    routes: { '/api/auth/code': () => ({ ok: false, status: 409, json: async () => ({ error: '该邮箱已注册，请直接登录' }) }) }
  });
  assert.equal((await taken.invoke('SOUTUI_ACCOUNT_CODE', extension + 'options.html', { email: 'a@b.com' })).error, '该邮箱已注册，请直接登录');

  const throttled = setup({ routes: { '/api/auth/code': () => ({ ok: false, status: 429, json: async () => { throw Error('no body'); } }) } });
  assert.equal((await throttled.invoke('SOUTUI_ACCOUNT_CODE', extension + 'options.html', { email: 'a@b.com' })).error, '请求过于频繁，请稍后再试');
});

test('registering stores the token, and signing out posts to logout and clears it', async () => {
  const registered = setup({
    cookie: null,
    routes: {
      '/api/auth/register': () => ({ ok: true, status: 201, json: async () => ({ ok: true, token: TOKEN }) })
    }
  });
  assert.deepEqual(plain(await registered.invoke('SOUTUI_ACCOUNT_REGISTER', extension + 'options.html', { email: 'a@b.com', code: '123456', password, remember: true })), { ok: true });
  assert.equal(registered.storage.soutuiAccountSession, TOKEN);
  assert.deepEqual(plain(JSON.parse(registered.requests[0].options.body)), { email: 'a@b.com', code: '123456', password });

  const { invoke, requests, storage } = setup({
    storage: { soutuiAccountSession: TOKEN },
    routes: { '/api/auth/logout': () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) }
  });
  assert.deepEqual(plain(await invoke('SOUTUI_ACCOUNT_SIGNOUT', extension + 'options.html')), { ok: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, origin + '/api/auth/logout');
  assert.equal(requests[0].options.method, 'POST');
  assert.deepEqual(plain(requests[0].options.headers), { Authorization: 'Bearer ' + TOKEN });
  assert.equal(requests[0].options.body, undefined);
  assert.equal('soutuiAccountSession' in storage, false);

  // An unreachable service still signs the user out locally.
  const offline = setup({ storage: { soutuiAccountSession: TOKEN }, response: () => { throw Error('offline'); } });
  assert.deepEqual(plain(await offline.invoke('SOUTUI_ACCOUNT_SIGNOUT', extension + 'options.html')), { ok: true });
  assert.equal('soutuiAccountSession' in offline.storage, false);
});

test('only trusted panels may drive sign-in, and only whitelisted fields reach the network', async () => {
  const { invoke, requests } = setup({ cookie: null, routes: { '/api/auth/login': authOk(TOKEN) } });
  assert.equal(await invoke('SOUTUI_ACCOUNT_LOGIN', 'https://qn.taobao.com/', { email: 'a@b.com', password }), undefined);
  assert.equal(await invoke('SOUTUI_ACCOUNT_LOGIN', extension + 'options.html', { email: 'a@b.com', password }, 'different-extension'), undefined);
  assert.equal(await invoke('SOUTUI_ACCOUNT_REGISTER', extension + 'content.js', { email: 'a@b.com', code: '123456', password }), undefined);
  assert.equal(await invoke('SOUTUI_ACCOUNT_CODE', extension + 'arbitrary.html', { email: 'a@b.com' }), undefined);
  assert.equal(await invoke('SOUTUI_ACCOUNT_SIGNOUT', 'https://other.example/'), undefined);
  assert.deepEqual(requests, []);

  // Fields that fail the whitelist are refused locally, never forwarded.
  const cases = [
    [{ email: 'not-an-email', password }, '请填写有效邮箱'],
    [{ email: `${'a'.repeat(250)}@b.com`, password }, '请填写有效邮箱'],
    [{ email: 'a@b.com', password: 'x'.repeat(300) }, '请填写密码'],
    [{ email: 'a@b.com' }, '请填写密码']
  ];
  for (const [bad, message] of cases) {
    const result = await invoke('SOUTUI_ACCOUNT_LOGIN', extension + 'options.html', bad);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_INPUT');
    assert.equal(result.error, message);
  }
  assert.equal((await invoke('SOUTUI_ACCOUNT_REGISTER', extension + 'options.html', { email: 'a@b.com', code: '12ab', password })).code, 'INVALID_INPUT');
  assert.equal((await invoke('SOUTUI_ACCOUNT_REGISTER', extension + 'options.html', { email: 'a@b.com', code: '123456', password: 'short' })).error, '请填写有效邮箱和至少 8 位密码');
  assert.deepEqual(requests, []);

  // A query string or fragment on the panel URL is still the panel.
  const accepted = await invoke('SOUTUI_ACCOUNT_LOGIN', extension + 'options.html#account', { email: 'a@b.com', password });
  assert.deepEqual(plain(accepted), { ok: true });
  assert.equal(requests.length, 1);
});

test('legacy mode (blank origin) issues no account request and touches no storage', async () => {
  for (const configured of ['', 'http://account.example', 'https://account.example/path']) {
    const { invoke, requests, reads, lookups } = setup({ configured });
    assert.equal(await invoke('SOUTUI_ACCOUNT_LOGIN', extension + 'options.html', { email: 'a@b.com', password }), undefined);
    assert.equal(await invoke('SOUTUI_ACCOUNT_REGISTER', extension + 'options.html', { email: 'a@b.com', code: '123456', password }), undefined);
    assert.equal(await invoke('SOUTUI_ACCOUNT_CODE', extension + 'options.html', { email: 'a@b.com' }), undefined);
    assert.equal(await invoke('SOUTUI_ACCOUNT_SIGNOUT', extension + 'options.html'), undefined);
    assert.equal(await invoke('SOUTUI_ACCOUNT_ME', extension + 'options.html'), undefined);
    assert.deepEqual(requests, []);
    assert.deepEqual(reads, []);
    assert.deepEqual(lookups, []);
  }
});
