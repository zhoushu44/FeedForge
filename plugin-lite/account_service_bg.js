(() => {
  'use strict';

  const origin = globalThis.soutuiAccountOrigin();
  if (!origin) return; // No independent requests or listeners in legacy mode.
  const loginCookie = 'soutui_account_session';
  // The session the plugin obtained itself by signing in from the panel. It wins
  // over the cookie so an in-extension login works even when SameSite=Strict
  // stops the cookie from ever reaching a chrome-extension:// request.
  const sessionKey = 'soutuiAccountSession';
  const center = origin + '/';
  const { hostname, protocol } = new URL(center);

  // ---------------------------------------------------------------------------
  // Auth endpoints. The token comes back in the response body, so every one of
  // these calls is credential-less (credentials:'omit'), uncached, and never
  // follows a redirect.
  // ---------------------------------------------------------------------------
  const AUTH_TIMEOUT_MS = 15000;
  const EMAIL_MAX = 254;
  const PASSWORD_MAX = 256;
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,512}$/;

  async function storedToken() {
    try {
      const record = await chrome.storage.local.get(sessionKey);
      const value = record && typeof record === 'object' ? record[sessionKey] : '';
      return typeof value === 'string' && TOKEN_RE.test(value) ? value : '';
    } catch { return ''; }
  }

  async function saveToken(token) {
    try { await chrome.storage.local.set({ [sessionKey]: token }); } catch {}
  }

  async function forgetToken() {
    try { await chrome.storage.local.remove(sessionKey); } catch {}
  }

  async function cookieToken() {
    const cookie = await chrome.cookies.get({ url: center, name: loginCookie });
    if (!cookie?.httpOnly || !cookie.hostOnly || cookie.domain !== hostname || cookie.path !== '/' || (protocol === 'https:' && !cookie.secure)) return '';
    return cookie.value || '';
  }

  // One order for every caller: the token this extension stored itself, else the
  // cookie a browser login would have left behind.
  async function sessionToken() {
    const stored = await storedToken();
    if (stored) return stored;
    return cookieToken();
  }

  async function request(path, token, payload, consume) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const headers = { Authorization: `Bearer ${token}` };
      if (payload) headers['Content-Type'] = 'application/json';
      const response = await fetch(origin + path, {
        method: payload ? 'POST' : 'GET',
        headers,
        body: payload ? JSON.stringify(payload) : undefined,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: controller.signal
      });
      // A rejected bearer token is worthless here, whether it came from storage
      // or from a cookie: drop the stored copy so the panel asks again.
      if (response.status === 401) await forgetToken();
      return await consume(response);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function postAuth(path, payload, token) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload) headers['Content-Type'] = 'application/json';
    return fetch(origin + path, {
      method: 'POST',
      headers,
      body: payload ? JSON.stringify(payload) : undefined,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
    });
  }

  async function readBody(response) {
    try {
      const data = await response.json();
      return data && typeof data === 'object' ? data : null;
    } catch { return null; }
  }

  // The server's own wording is shown when it has some; otherwise a fixed Chinese
  // fallback. Never echo anything else the server sent.
  function serverError(data, fallback) {
    const text = typeof data?.error === 'string' ? data.error.trim() : '';
    return text ? text.slice(0, 200) : fallback;
  }

  /* ---------------------------- field whitelist ---------------------------- */
  // Only these three fields ever travel from a panel message to the network.

  function emailOf(message) {
    const value = typeof message?.email === 'string' ? message.email.trim() : '';
    return value.length <= EMAIL_MAX && EMAIL_RE.test(value) ? value : '';
  }

  // Never trimmed: the password must match exactly what the web login page would
  // hash. It is also never logged, stored or echoed back to the caller.
  function passwordOf(message) {
    const value = typeof message?.password === 'string' ? message.password : '';
    return value && value.length <= PASSWORD_MAX ? value : '';
  }

  function codeOf(message) {
    const value = typeof message?.code === 'string' ? message.code.trim() : '';
    return /^\d{6}$/.test(value) ? value : '';
  }

  const signedOut = expired => expired
    ? { ok: false, code: 'NO_TOKEN', expired: true, message: '登录已过期，请重新登录' }
    : { ok: false, code: 'NO_TOKEN' };
  const unavailable = () => ({ ok: false, code: 'ACCOUNT_SERVICE_UNAVAILABLE' });

  async function getAccount() {
    const token = await sessionToken();
    if (!token) return signedOut(false);
    return request('/api/me', token, null, async response => {
      if (response.status === 401) return signedOut(true);
      if (!response.ok) return unavailable();
      const account = await response.json();
      const handle = typeof account?.account === 'string' && account.account
        ? account.account
        : typeof account?.email === 'string' ? account.email : '';
      if (!handle || !Number.isFinite(account?.balance_points)) return unavailable();
      return {
        ok: true,
        account: handle,
        displayName: typeof account.display_name === 'string' ? account.display_name : '',
        balance: account.balance_points,
        unlimited: account.unlimited === true
      };
    });
  }

  // Per-action point prices, so a panel can show the cost before a run.
  // Only enabled capabilities appear; the server decides the real price.
  async function getCapabilities() {
    const token = await sessionToken();
    if (!token) return signedOut(false);
    return request('/api/generation/capabilities', token, null, async response => {
      if (response.status === 401) return signedOut(true);
      if (!response.ok) return unavailable();
      const data = await response.json();
      const kinds = data?.kinds;
      if (!kinds || typeof kinds !== 'object') return unavailable();
      const clean = {};
      for (const kind of ['chat', 'image', 'video']) {
        const entry = kinds[kind];
        if (!entry?.enabled) continue;
        if (!Number.isSafeInteger(entry.points) || entry.points <= 0) return unavailable();
        clean[kind] = entry.points;
      }
      return { ok: true, prices: clean };
    });
  }

  // Login and register differ only in the endpoint, the payload and the wording
  // used when the server refuses; both return the same {ok} / {ok:false,error}.
  async function authFlow(send, wording) {
    let response;
    try {
      response = await send();
    } catch {
      return { ok: false, code: 'NETWORK', error: '连不上账号服务，请检查网络后重试' };
    }
    const data = await readBody(response);
    if (response.ok) {
      const token = typeof data?.token === 'string' ? data.token.trim() : '';
      if (!TOKEN_RE.test(token)) return unavailable();
      await saveToken(token);
      return { ok: true };
    }
    return {
      ok: false,
      code: response.status === 401 ? 'UNAUTHORIZED' : 'AUTH_FAILED',
      error: serverError(data, response.status === 401 ? wording.unauthorized : wording.fallback)
    };
  }

  async function signIn(message) {
    const email = emailOf(message);
    const password = passwordOf(message);
    if (!email) return { ok: false, code: 'INVALID_INPUT', error: '请填写有效邮箱' };
    if (!password) return { ok: false, code: 'INVALID_INPUT', error: '请填写密码' };
    return authFlow(() => postAuth('/api/auth/login', { email, password }), {
      unauthorized: '邮箱或密码错误',
      fallback: '登录失败，请稍后重试'
    });
  }

  async function registerAccount(message) {
    const email = emailOf(message);
    const code = codeOf(message);
    const password = passwordOf(message);
    if (!email) return { ok: false, code: 'INVALID_INPUT', error: '请填写有效邮箱' };
    if (!code) return { ok: false, code: 'INVALID_INPUT', error: '请输入 6 位数字验证码' };
    if (!password || password.length < 8) return { ok: false, code: 'INVALID_INPUT', error: '请填写有效邮箱和至少 8 位密码' };
    return authFlow(() => postAuth('/api/auth/register', { email, code, password }), {
      unauthorized: '该邮箱已注册，请直接登录',
      fallback: '注册失败，请稍后重试'
    });
  }

  async function sendCode(message) {
    const email = emailOf(message);
    if (!email) return { ok: false, code: 'INVALID_INPUT', error: '请填写有效邮箱' };
    let response;
    try {
      response = await postAuth('/api/auth/code', { email });
    } catch {
      return { ok: false, code: 'NETWORK', error: '连不上账号服务，请检查网络后重试' };
    }
    const data = await readBody(response);
    if (!response.ok) {
      return {
        ok: false,
        code: 'CODE_FAILED',
        error: serverError(data, response.status === 429 ? '请求过于频繁，请稍后再试' : '验证码发送失败，请稍后再试')
      };
    }
    // The server owns the cooldown; the panel only enforces it.
    const cooldown = Number.isSafeInteger(data?.cooldown) && data.cooldown > 0 && data.cooldown <= 3600 ? data.cooldown : 60;
    const expiresIn = Number.isSafeInteger(data?.expires_in) && data.expires_in > 0 && data.expires_in <= 86400 ? data.expires_in : 600;
    return { ok: true, cooldown, expiresIn };
  }

  // Best effort server call, unconditional local sign-out: the user must always
  // be able to leave even when the service is unreachable.
  async function signOut() {
    const token = await sessionToken();
    if (token) {
      try { await postAuth('/api/auth/logout', null, token); } catch {}
    }
    await forgetToken();
    return { ok: true };
  }

  const panelUrls = new Set(['options.html', 'popup.html'].map(path => chrome.runtime.getURL(path)));
  const handlers = new Map([
    ['SOUTUI_ACCOUNT_ME', () => getAccount()],
    ['SOUTUI_ACCOUNT_OPEN', () => Promise.resolve().then(() => chrome.tabs.create({ url: center, active: true })).then(() => ({ ok: true }))],
    ['SOUTUI_ACCOUNT_CAPABILITIES', () => getCapabilities()],
    ['SOUTUI_ACCOUNT_CODE', message => sendCode(message)],
    ['SOUTUI_ACCOUNT_LOGIN', message => signIn(message)],
    ['SOUTUI_ACCOUNT_REGISTER', message => registerAccount(message)],
    ['SOUTUI_ACCOUNT_SIGNOUT', () => signOut()]
  ]);

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    const handler = handlers.get(message?.type);
    if (!handler) return;
    if (sender?.id !== chrome.runtime.id || !panelUrls.has(sender.url?.split(/[?#]/, 1)[0])) return;
    Promise.resolve().then(() => handler(message)).then(reply, () => reply(unavailable()));
    return true;
  });

  // Worker-only lifecycle hook: no arbitrary event or token message handler.
  // Best effort. No persisted credentials/events, and no telemetry under a
  // different session if the user signs out or switches accounts mid-run.
  globalThis.SoutuiAccountTelemetry = Object.freeze({
    startVideoBatch() {
      const taskId = crypto.randomUUID();
      const send = (token, seq, status) => request('/api/tasks/events', token, {
        task_id: taskId,
        event_id: crypto.randomUUID(),
        seq,
        kind: 'video',
        status
      }, response => response.ok);
      const started = sessionToken().then(async token => token && await send(token, 0, 'running') ? token : '').catch(() => '');
      let finished = false;
      return status => {
        if (finished || !['succeeded', 'failed', 'cancelled'].includes(status)) return;
        finished = true;
        return started.then(async token => {
          if (token && await sessionToken() === token) await send(token, 1, status);
        }).catch(() => {});
      };
    }
  });
})();
