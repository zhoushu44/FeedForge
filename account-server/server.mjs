import { setDefaultResultOrder } from 'node:dns';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openStore, packs, sessionSeconds } from './store.mjs';
import { openMailer } from './mail.mjs';
import { openVerifyCodes } from './verify-code.mjs';
import { openPayments } from './payments.mjs';
import { openGeneration, readUploadBody } from './generation.mjs';
import { POINTS_PER_YUAN, imagesPerSet, signupGift, signupGiftPoints, toYuan, unitLabels, unitPoints } from './pricing.mjs';
// This box has no IPv6 route, while the model gateway serves result images from
// rotating Cloudflare hostnames that answer with both AAAA and A records. A wasted
// IPv6 attempt could burn a whole paid job, so resolve IPv4 first.
setDefaultResultOrder('ipv4first');

// Sign-up is e-mail-code based and the code is mailed from a single QQ mailbox,
// so overseas domains rarely reach the inbox and throwaway addresses make abuse
// cheap. Registration therefore accepts only the providers people actually use
// here, plus Gmail. The list lives in ALLOWED_EMAIL_DOMAINS (comma separated);
// an empty value switches the check off. Matching is by suffix, so 'qq.com'
// already covers 'vip.qq.com' while 'qq.com.evil.net' is still refused.
const defaultEmailDomains = ['qq.com', 'foxmail.com', '163.com', '126.com', 'yeah.net', 'sina.com', 'sohu.com', 'gmail.com', 'googlemail.com'];
const emailDomainLabels = { 'qq.com': 'QQ 邮箱', 'foxmail.com': 'Foxmail', '163.com': '163', '126.com': '126',
  'yeah.net': 'Yeah', 'sina.com': '新浪', 'sohu.com': '搜狐', 'gmail.com': 'Gmail', 'googlemail.com': 'Gmail' };
const domainList = value => (Array.isArray(value) ? value.join(',') : String(value ?? ''))
  .split(/[\s,，、]+/).map(item => item.trim().toLowerCase().replace(/^\.+|\.+$/g, '')).filter(Boolean);

// Page routes. Every page has its own script because the CSP forbids inline JS.
const PAGES = {
  '/': ['home.html', 'text/html'],
  '/login': ['auth.html', 'text/html'],
  '/register': ['auth.html', 'text/html'],
  '/console': ['console.html', 'text/html'],
  '/payment-done': ['payment-done.html', 'text/html'],
  '/admin': ['admin.html', 'text/html'],
  '/site.css': ['site.css', 'text/css'],
  '/home.js': ['home.js', 'text/javascript'],
  '/auth.js': ['auth.js', 'text/javascript'],
  '/console.js': ['console.js', 'text/javascript'],
  '/payment-done.js': ['payment-done.js', 'text/javascript'],
  '/admin.js': ['admin.js', 'text/javascript'],
  '/admin.css': ['admin.css', 'text/css'],
};
// Pages load on first request and are cached after that: a page that has not been
// built yet answers 404 instead of taking the whole server down at import time.
const assets = new Map();
// /login and /register share one document. The mode is baked in at serve time, so
// the very first paint already shows the right tab, title and form — no flash of
// the login form on /register, and it still works if the script never runs.
function authVariant(html, pathname) {
  if (pathname !== '/register') return html;
  return html
    .replace('<title>登录 · 搜推图文</title>', '<title>注册 · 搜推图文</title>')
    .replace('data-auth-mode="login"', 'data-auth-mode="register"')
    .replace('id="tab-login" aria-selected="true"', 'id="tab-login" aria-selected="false"')
    .replace('id="tab-register" aria-selected="false"', 'id="tab-register" aria-selected="true"');
}
function asset(pathname) {
  if (assets.has(pathname)) return assets.get(pathname);
  const entry = PAGES[pathname];
  if (!entry) return null;
  try {
    let data = readFileSync(new URL('./web/' + entry[0], import.meta.url));
    if (pathname === '/login' || pathname === '/register') {
      data = Buffer.from(authVariant(data.toString('utf8'), pathname), 'utf8');
    }
    const value = [data, entry[1]];
    assets.set(pathname, value);
    return value;
  } catch { return null; }
}
// The packaged extension is served as a file so the site can hand it out.
let downloadLoaded = false;
let download = null;
function getDownload() {
  if (downloadLoaded) return download;
  downloadLoaded = true;
  try {
    const data = readFileSync(new URL('./web/download/plugin.zip', import.meta.url));
    const meta = JSON.parse(readFileSync(new URL('./web/download/version.json', import.meta.url), 'utf8'));
    download = { data, version: meta.version, notes: meta.notes ?? '', size: meta.size ?? data.byteLength };
  } catch { download = null; }
  return download;
}
// 原生自动更新用的两份文件，由 tools/crx_pack.mjs 生成，随镜像一起打包：
// update.xml 告诉 Chrome「最新版本是多少、去哪里下」，CRX 是签名过的安装包。
// 注意：这两个是构建产物，改了插件就要重新打包并重新部署，否则 Chrome 看到的还是旧版本。
let crxLoaded = false;
let crx = null;
function getCrx() {
  if (crxLoaded) return crx;
  crxLoaded = true;
  try {
    crx = {
      data: readFileSync(new URL('./web/download/plugin.crx', import.meta.url)),
      xml: readFileSync(new URL('./web/download/update.xml', import.meta.url), 'utf8')
    };
  } catch { crx = null; }
  return crx;
}
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const send = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
const now = () => Date.now();
async function body(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(415,'需要 JSON 请求');
  const parts = []; let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > 4096) { req.resume(); fail(413,'请求过长'); }
    parts.push(part);
  }
  let result;
  try { result = JSON.parse(Buffer.concat(parts)); } catch { fail(400,'JSON 无效'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) fail(400,'JSON 无效');
  return result;
}

async function readText(req, limit = 8192) {
  const parts = []; let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > limit) { req.resume(); fail(413,'请求过长'); }
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

export function makeServer({ dbPath, origin, originAliases = [], demo = false, allowRegistration = demo, allowedEmailDomains, signupBonusPoints: signupBonusOption, assetsDir, signingKeyFile, modelConfig, store: providedStore, mailer = null, verifyCodes = null, payments = null } = {}) {
  const url = new URL(origin);
  const loopback = ['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  // Plain HTTP is accepted only for loopback or a literal IPv4 host, so a box
  // can run before it has a domain and a certificate. Anything named must be
  // HTTPS: over plain HTTP the password and session cookie travel in clear.
  const bareIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname)
    && url.hostname.split('.').every(part => Number(part) <= 255);
  const plainAllowed = url.protocol === 'http:' && (loopback || bareIpv4);
  if (url.origin !== origin || (url.protocol !== 'https:' && !plainAllowed)) throw new Error('PUBLIC_ORIGIN 必须是无路径的 HTTPS 源（本机或纯 IP 可用 HTTP）');
  // Extra origins accepted for mutations: lets the box answer on both the domain
  // and the bare IP while users migrate, without loosening the exact-match rule.
  const allowedOrigins = new Set([origin]);
  for (const alias of originAliases) {
    const parsed = new URL(alias);
    if (parsed.origin !== alias) throw new Error('PUBLIC_ORIGIN_ALIASES 必须是无路径的源');
    allowedOrigins.add(alias);
  }
  if (demo && !loopback) throw new Error('演示结算只能使用本机地址');
  // `undefined` means "use the built-in list"; an explicit '' means "no limit",
  // which is what the tests and a self-hosted private box want.
  const emailDomains = allowedEmailDomains === undefined
    ? domainList(process.env.ALLOWED_EMAIL_DOMAINS ?? defaultEmailDomains.join(','))
    : domainList(allowedEmailDomains);
  const emailDomainHint = emailDomains.length
    ? `注册仅支持 ${[...new Set(emailDomains.map(domain => emailDomainLabels[domain] || domain))].join('、')}，请更换常用邮箱后再试`
    : '';
  const emailDomainAllowed = email => {
    if (!emailDomains.length) return true;
    const host = email.slice(email.lastIndexOf('@') + 1);
    return emailDomains.some(domain => host === domain || host.endsWith('.' + domain));
  };
  // 新用户注册礼：7 天 × 每天 10 套，折成点数一次性发放。`undefined` 用
  // pricing.mjs 的口径（3150 点），显式 0 关闭 —— 内部实例和测试常要关掉。
  const bonusSetting = signupBonusOption === undefined ? process.env.SIGNUP_BONUS_POINTS : signupBonusOption;
  const signupBonusPoints = bonusSetting === undefined || bonusSetting === ''
    ? signupGiftPoints
    : (Number.isSafeInteger(Number(bonusSetting)) && Number(bonusSetting) >= 0 ? Number(bonusSetting) : signupGiftPoints);
  if (!providedStore) mkdirSync(dirname(dbPath), { recursive: true });
  // A caller that needs its own handle on the database (the model configuration)
  // opens the store and passes it in, so the file has exactly one connection.
  const store = providedStore || openStore(dbPath);
  // Assets default next to the database so a single volume covers both.
  const generation = openGeneration({
    db: store.database(),
    billing: store.billing,
    assetsDir: assetsDir || resolve(dirname(dbPath), 'assets'),
    signingKeyFile: signingKeyFile || resolve(dirname(dbPath), 'asset-links.key'),
  });
  if (modelConfig) generation.setRegistry(modelConfig.registry());
  generation.reconcile();
  const sweep = setInterval(() => { try { generation.purgeExpired(); } catch {} }, 6 * 3600_000);
  sweep.unref();
  const rates = new Map(), taskRates = new Map(); let activeAuth = 0;
  function limitTasks(user) {
    const t = now();
    for (const [id, entry] of taskRates) if (entry.until <= t) taskRates.delete(id);
    if (taskRates.size >= 10_000 && !taskRates.has(user)) fail(429,'请求过多，请稍后重试');
    const entry = taskRates.get(user) || {count:0,until:t+60_000};
    if (++entry.count > 120) fail(429,'任务日志上报过于频繁');
    taskRates.set(user,entry);
  }
  const sessionCookie = (token, age) => `soutui_account_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === 'https:' ? '; Secure' : ''}`;
  function limit(req) {
    const t = now(), key = req.socket.remoteAddress;
    for (const [k, v] of rates) if (v.until <= t) rates.delete(k);
    const entry = rates.get(key) || { count: 0, until: t + 60_000 };
    if (++entry.count > 20 || activeAuth >= 4) fail(429,'请求过多，请稍后重试');
    if (rates.size < 10_000 || rates.has(key)) rates.set(key, entry); else fail(429,'请求过多，请稍后重试');
  }
  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    // Images may come from the payment gateway (its QR code) and from this
    // server; nothing else is allowed to load.
    const imgSrc = ["'self'", 'data:', payments?.origin].filter(Boolean).join(' ');
    res.setHeader('Content-Security-Policy',`default-src 'none'; script-src 'self'; style-src 'self'; img-src ${imgSrc}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    try {
      const { pathname } = new URL(req.url, origin);
      const method = req.method;
      if (method === 'GET') {
        const page = asset(pathname);
        if (page) { res.writeHead(200, { 'Content-Type': `${page[1]}; charset=utf-8` }); return res.end(page[0]); }
      }
      if (method === 'GET' && pathname === '/healthz') return send(res,200,{ok:true});
      if (method === 'GET' && pathname === '/api/version') {
        const pack = getDownload();
        return send(res,200,{ version: pack?.version ?? null, size: pack?.size ?? null, notes: pack?.notes ?? '', available: Boolean(pack) });
      }
      if (method === 'GET' && pathname === '/download/plugin.zip') {
        const pack = getDownload();
        if (!pack) fail(404,'插件包尚未发布');
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': pack.data.byteLength,
          'Content-Disposition': `attachment; filename="soutui-plugin-${pack.version}.zip"` });
        return res.end(pack.data);
      }
      // Chrome 的自动更新入口。策略里写的 update_url 指向这里；
      // 它返回的 version 严格大于已装版本时，Chrome 会自己把 CRX 下下来装上。
      if (method === 'GET' && pathname === '/update.xml') {
        const pack = getCrx();
        if (!pack) fail(404,'更新清单尚未发布');
        res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': Buffer.byteLength(pack.xml) });
        return res.end(pack.xml);
      }
      if (method === 'GET' && pathname === '/download/plugin.crx') {
        const pack = getCrx();
        if (!pack) fail(404,'CRX 安装包尚未发布');
        res.writeHead(200, { 'Content-Type': 'application/x-chrome-extension', 'Content-Length': pack.data.byteLength,
          'Content-Disposition': 'attachment; filename="soutui-plugin.crx"' });
        return res.end(pack.data);
      }
      if (method === 'GET' && pathname === '/api/billing/config') {
        const kinds = generation.capabilities();
        const price_rules = Object.fromEntries(['chat', 'image', 'video'].map(kind => [kind, {
          points: unitPoints(kind, kinds[kind]?.points), unit: unitLabels[kind],
          yuan: toYuan(unitPoints(kind, kinds[kind]?.points)).toFixed(2),
        }]));
        // 一套按当前出图单价折算：运营改了单张点数，「注册礼够几套」也跟着变。
        const setPoints = Math.max(1, imagesPerSet * unitPoints('image', kinds.image?.points));
        return send(res,200,{ demo, allowRegistration, pay_enabled: Boolean(payments?.enabled),
          // The sign-up form mirrors this list so a wrong suffix is caught before
          // the request, but the server check below is the one that decides.
          email_domains: emailDomains, email_domain_hint: emailDomainHint,
          // 注册礼：页面上的「送多少点、够跑几套」都从这里来，改活动不用改页面。
          signup_bonus_points: signupBonusPoints,
          signup_bonus_sets: signupBonusPoints > 0 ? Math.floor(signupBonusPoints / setPoints) : 0,
          signup_bonus_days: signupGift.days, signup_bonus_sets_per_day: signupGift.setsPerDay,
          points_per_set: setPoints, images_per_set: imagesPerSet,
          points_per_yuan: POINTS_PER_YUAN, price_rules,
          packs: payments?.enabled ? payments.packs() : demo ? packs : [], version: getDownload()?.version ?? null });
      }
      // The gateway posts form-encoded notices from its own servers: no Origin, no
      // session, no JSON body. The signature is the only authentication, so this
      // route has to sit before the origin gate and the session check.
      if ((method === 'POST' || method === 'GET') && pathname === '/api/pay/notify') {
        if (!payments?.enabled) fail(503,'支付未配置');
        const query = Object.fromEntries(new URL(req.url, origin).searchParams);
        const posted = method === 'POST' ? Object.fromEntries(new URLSearchParams(await readText(req))) : {};
        const params = { ...query, ...posted };
        // 网关通知不是浏览器发的，浏览器里什么都看不到：把关键字段和服务端的
        // 处理结果打进容器日志，事后 `docker logs | grep pay/notify` 就能对账。
        const trace = `out=${params.out_trade_no ?? '-'} trade=${params.trade_no ?? '-'} `
          + `status=${params.trade_status ?? '-'} money=${params.money ?? '-'} type=${params.type ?? '-'}`;
        try {
          const done = await payments.notify(params);
          console.log(`[pay/notify] ok ${trace} order=${done.order_id} settled=${done.settled} points=${done.points} verified=${done.verified_by}`);
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('success');
        } catch (error) {
          console.warn(`[pay/notify] fail ${trace} reason=${error.message}`);
          throw error;
        }
      }
      if (method === 'OPTIONS' && pathname.startsWith('/api/')) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Request-Id',
          'Access-Control-Max-Age': '600'
        });
        return res.end();
      }
      const bearer = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
      // Readable only for token requests: cookie sessions stay same-origin.
      if (bearer) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Vary', 'Origin');
      }
      // These are called by the extension service worker with a bearer token and
      // no cookie. A cross-site page cannot set Authorization without a
      // preflight, which this server never answers, so an absent Origin is safe
      // here and elsewhere the origin must match exactly.
      const bearerOnly = method === 'POST'
        && ['/api/tasks/events', '/api/generation/jobs', '/api/generation/uploads',
          '/api/plugin/shops/bind'].includes(pathname);
      const taskWrite = method === 'POST' && pathname === '/api/tasks/events';
      // The extension owns its sign-in form, so it also calls the auth endpoints
      // from a chrome-extension:// origin. A SameSite=Strict session cookie never
      // travels on those requests, so the token comes back in the body instead.
      // Every other mutation still requires the exact page origin.
      const extensionOrigin = /^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin ?? '');
      const authPath = ['/api/auth/register', '/api/auth/login', '/api/auth/code', '/api/auth/logout'].includes(pathname);
      const extensionAuth = extensionOrigin && method === 'POST' && authPath;
      // A chrome-extension:// origin cannot be forged by a web page, and extension
      // requests carry a Bearer token instead of the SameSite=Strict session cookie,
      // so extension-initiated writes are safe to accept on every path — the plugin
      // needs them for recharging, not just for login.
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !bearerOnly && !extensionOrigin
        && !allowedOrigins.has(req.headers.origin ?? '')) fail(403,'来源不匹配');
      // A signed media link carries its own capability, so it must resolve
      // before the session check: the plugin's page contexts have no cookie.
      const signedAsset = /^\/api\/generation\/assets\/([a-f0-9-]{36})$/.exec(pathname);
      if (method === 'GET' && signedAsset && req.url.includes('t=')) {
        const asset = generation.asset(null, signedAsset[1], new URL(req.url, origin).searchParams.get('t') ?? '');
        if (!asset) fail(404,'生成结果不存在或已过期');
        res.writeHead(200, { 'Content-Type': asset.mime_type, 'Content-Length': asset.data.byteLength,
          'Cache-Control': 'private, max-age=600' });
        return res.end(asset.data);
      }
      // Sign-in is by e-mail address. Registration needs a code mailed to that
      // address, so an account cannot be created for a mailbox nobody controls.
      // Addresses pasted out of a phone mail client often carry a full-width @,
      // zero-width characters or a trailing dot; clean those before judging, or a
      // correct QQ address gets refused as "unsupported domain".
      const cleanEmailText = value => (typeof value === 'string'
        ? value.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/＠/g, '@').trim().toLowerCase().replace(/\.+$/, '')
        : '');
      const normalizeEmail = value => {
        const text = cleanEmailText(value);
        return text.length <= 254 && /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,}$/.test(text) ? text : '';
      };
      const wantsCode = method === 'POST' && pathname === '/api/auth/code';
      if (wantsCode || (method === 'POST' && ['/api/auth/register','/api/auth/login'].includes(pathname))) {
        if (wantsCode) limit(req);
        if (wantsCode && !allowRegistration) fail(403,'暂未开放注册');
        if (wantsCode && !(mailer && verifyCodes)) fail(503,'邮件服务未配置，暂时无法注册');
        const input = await body(req);
        // `account` stays readable for the legacy non-e-mail 管理员账号.
        const raw = input.email ?? input.account;
        const email = wantsCode ? normalizeEmail(raw) : cleanEmailText(raw);
        const password = input.password;
        if (wantsCode) {
          if (!email) fail(400,'请填写有效邮箱');
          // Refused before the address is probed or a code is issued: says what is
          // accepted, burns no cooldown, and never reaches the mailer.
          if (!emailDomainAllowed(email)) fail(400, emailDomainHint || '该邮箱暂不支持注册');
          if (store.find(email)) fail(409,'该邮箱已注册，请直接登录');
          let issued;
          try { issued = verifyCodes.issue(email); }
          catch (error) { fail(error.status || 400, error.message); }
          const minutes = Math.round(issued.expires_in / 60);
          try {
            await mailer.send({
              to: email,
              subject: '搜推图文 注册验证码',
              text: `你的注册验证码是 ${issued.code}\n\n${minutes} 分钟内有效，最多可尝试 5 次。\n如果不是你本人在注册，忽略这封邮件即可。`,
            });
          } catch (error) {
            verifyCodes.drop(email);
            console.error('验证码邮件发送失败', error.message);
            fail(503, '验证码发送失败，请稍后重试');
          }
          return send(res,200,{ ok: true, cooldown: 60, expires_in: issued.expires_in });
        }
        if (!email || typeof password !== 'string' || Buffer.byteLength(password) > 256 || password.length < 8) {
          fail(400, pathname.endsWith('/register') ? '请填写有效邮箱和至少 8 位密码' : '请填写邮箱和密码');
        }
        if (activeAuth >= 4) fail(429,'请求过多，请稍后重试');
        activeAuth++;
        try {
          if (pathname.endsWith('/register')) {
            if (!allowRegistration) fail(403,'暂未开放注册');
            if (!verifyCodes) fail(503,'邮件服务未配置，暂时无法注册');
            // Same list as the code step: tightening the rule must not leave a
            // previously issued code able to create an account.
            if (!emailDomainAllowed(email)) fail(400, emailDomainHint || '该邮箱暂不支持注册');
            verifyCodes.check(email, String(input.code ?? ''));
            const id = await store.register(email, password);
            if (!id) fail(409,'该邮箱已注册');
            // 自助注册才发：管理员建号和命令行建号都由人工决定初始点数。
            // 发放失败不该让注册整体失败 —— 账号已经建好了，报错会让人以为没注册成功。
            if (signupBonusPoints > 0) {
              try { store.grantSignupBonus(id, signupBonusPoints); }
              catch (error) { console.error('注册赠礼发放失败', email, error.message); }
            }
            const token = store.session(id);
            res.setHeader('Set-Cookie',sessionCookie(token,sessionSeconds));
            return send(res,201, extensionAuth ? { ok: true, token } : { ok: true });
          }
          const id = await store.authenticate(email,password);
          if (!id) fail(401,'邮箱或密码错误');
          const token = store.session(id);
          res.setHeader('Set-Cookie',sessionCookie(token,sessionSeconds));
          return send(res,200, extensionAuth ? { ok: true, token } : { ok: true });
        } finally { activeAuth--; }
      }
      const token = taskWrite ? bearer : bearer ?? req.headers.cookie?.match(/(?:^|;\s*)soutui_account_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
      if (!pathname.startsWith('/api/')) fail(404,'页面不存在');
      const user = store.user(token);
      if (!user) fail(401,'请先登录');
      if (method === 'POST' && pathname === '/api/auth/logout') {
        store.logout(token);
        res.setHeader('Set-Cookie',sessionCookie('',0)); return send(res,200,{ok:true});
      }
      const ops = store.operations;
      if (method === 'GET' && pathname === '/api/me') return send(res,200,{...store.account(user),unlimited:false,admin:ops.isAdmin(user)});
      // The plugin reports the shop it is driving so the operator can see which
      // store an account is working on. Recording it is best effort: a bad value
      // is a 400 the plugin ignores, never a blocked generation.
      if (method === 'POST' && pathname === '/api/plugin/shops/bind') {
        const input = await body(req);
        if (!store.bindShop(user, input.shop_id, input.shop_nick)) fail(400, '店铺编号不正确');
        return send(res,200,{ ok: true });
      }
      const query = Object.fromEntries(new URL(req.url, origin).searchParams);
      if (pathname.startsWith('/api/admin/')) {
        if (!ops.isAdmin(user)) fail(403,'需要管理员权限');
        if (method === 'GET' && pathname === '/api/admin/users') return send(res,200,ops.listUsers(query));
        if (method === 'GET' && pathname === '/api/admin/orders') return send(res,200,ops.listOrders(query));
        // 补单：网关通知丢失时，管理员核对账单后把「待支付」订单结清。
        if (method === 'POST' && pathname === '/api/admin/orders/settle') return send(res,200,ops.settleOrder(user,await body(req)));
        // Creating an account here skips the mailed code: the管理员 is trusted and
        // usually sets up a mailbox the person may not read yet.
        if (method === 'POST' && pathname === '/api/admin/users') {
          const input = await body(req);
          const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
          const password = input.password;
          const points = input.points === undefined || input.points === '' ? 0 : Number(input.points);
          if (!/^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,}$/.test(email) || typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 256) {
            fail(400,'请填写有效邮箱和至少 8 位密码');
          }
          if (!Number.isInteger(points) || points < 0 || points > 1_000_000) fail(400,'初始点数需为 0 到 1000000 的整数');
          const id = await store.register(email, password);
          if (!id) fail(409,'该邮箱已注册');
          if (input.admin === true) store.setAdmin(email);
          // reason 必须是调账枚举里的值，否则 adjustPoints 会判 400（旧写法传的是
          // 一句自由文本，带初始点数建号会直接失败）。
          if (points > 0) ops.adjustPoints(user, { user_id: id, delta: points, reason: 'manual_credit' });
          return send(res,201,{ ...store.account(id), is_admin: ops.isAdmin(id) });
        }
        if (method === 'GET' && pathname === '/api/admin/adjustments') return send(res,200,ops.listAdjustments(query));
        if (method === 'POST' && pathname === '/api/admin/adjustments') return send(res,200,ops.adjustPoints(user,await body(req)));
        if (method === 'GET' && pathname === '/api/admin/tasks') return send(res,200,query.user_id ? ops.listTasks(query.user_id,query) : ops.listAllTasks(query));
        const events = /^\/api\/admin\/tasks\/([a-f0-9-]{36})\/events$/.exec(pathname);
        if (method === 'GET' && events) return send(res,200,ops.listTaskEvents(query.user_id,events[1],query));
        if (method === 'GET' && pathname === '/api/admin/generation') {
          return send(res,200,generation.listByState(query.state || 'review', Number(query.limit) || 50));
        }
        const reviewJob = /^\/api\/admin\/generation\/([a-f0-9-]{36})\/resolve$/.exec(pathname);
        if (method === 'POST' && reviewJob) {
          const input = await body(req);
          return send(res,200,generation.resolve(reviewJob[1], input.outcome));
        }
        if (!modelConfig) fail(503,'模型配置未启用');
        if (method === 'GET' && pathname === '/api/admin/model-config') return send(res,200,modelConfig.list());
        const oneKind = /^\/api\/admin\/model-config\/(chat|image|video)$/.exec(pathname);
        if (method === 'PUT' && oneKind) {
          await modelConfig.save(oneKind[1], await body(req));
          // Rebuild after every save so an edit takes effect without a restart.
          // A configuration that no longer validates keeps the previous registry
          // rather than silently disabling a working capability.
          try { generation.setRegistry(modelConfig.registry()); }
          catch (error) { console.warn('[model-config] 配置未生效:', error?.message); }
          return send(res,200,modelConfig.list());
        }
        fail(404,'接口不存在');
      }
      if (taskWrite) {
        limitTasks(user);
        return send(res,200,ops.ingestTaskEvent(user,await body(req)));
      }
      if (method === 'GET' && pathname === '/api/tasks') return send(res,200,ops.listTasks(user,query));
      const events = /^\/api\/tasks\/([a-f0-9-]{36})\/events$/.exec(pathname);
      if (method === 'GET' && events) return send(res,200,ops.listTaskEvents(user,events[1],query));
      if (method === 'GET' && pathname === '/api/billing/orders') return send(res,200,store.orders(user));
      if (method === 'GET' && pathname === '/api/billing/ledger') return send(res,200,store.ledger(user));
      if (method === 'POST' && pathname === '/api/pay/create') {
        if (!payments?.enabled) fail(503,'支付未配置');
        const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
        return send(res,201, await payments.create(user, await body(req), ip));
      }
      if (method === 'GET' && pathname === '/api/pay/status') {
        if (!payments?.enabled) fail(503,'支付未配置');
        return send(res,200, await payments.status(user, query.id));
      }
      if (method === 'POST' && pathname === '/api/billing/orders') {
        if (!demo) fail(503,'尚未开通在线充值');
        const input = await body(req), pack = packs.find(p => p.id === input.pack);
        if (!pack || typeof input.request_id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.request_id)) fail(400,'套餐或请求编号无效');
        const order = store.createOrder(user,pack,input.request_id);
        if (order.pack !== pack.id) fail(409,'请求编号已用于其他套餐');
        return send(res,201,order);
      }
      const settlement = /^\/api\/billing\/orders\/([a-f0-9-]{36})\/demo-credit$/.exec(pathname);
      if (method === 'POST' && settlement && demo) {
        const order = store.creditDemoOrder(user,settlement[1]);
        if (!order) fail(404,'订单不存在');
        return send(res,200,order);
      }

      // ---- Server-side model execution. The client never sees a provider
      // endpoint, model id, credential or price it could tamper with. ----
      if (method === 'GET' && pathname === '/api/generation/capabilities') {
        return send(res,200,{ kinds: generation.capabilities() });
      }
      if (method === 'GET' && pathname === '/api/generation/jobs') return send(res,200,store.jobs(user));
      if (method === 'POST' && pathname === '/api/generation/jobs') {
        const created = await generation.create(user, await body(req));
        // 202 only for a newly accepted job; a replay returns the same job as 200.
        return send(res, created.created ? 202 : 200, created.job);
      }
      if (method === 'POST' && pathname === '/api/generation/uploads') {
        return send(res, 201, generation.upload(user, await readUploadBody(req)));
      }
      const oneJob = /^\/api\/generation\/jobs\/([a-f0-9-]{36})$/.exec(pathname);
      if (method === 'GET' && oneJob) {
        const job = generation.get(user, oneJob[1]);
        if (!job) fail(404,'任务不存在');
        return send(res,200,job);
      }
      const oneAsset = /^\/api\/generation\/assets\/([a-f0-9-]{36})$/.exec(pathname);
      if (method === 'GET' && oneAsset) {
        const asset = generation.asset(user, oneAsset[1]);
        if (!asset) fail(404,'生成结果不存在或已过期');
        res.writeHead(200, { 'Content-Type': asset.mime_type, 'Content-Length': asset.data.byteLength });
        return res.end(asset.data);
      }
      fail(404,'接口不存在');
    } catch (error) {
      if (!error.status) console.error(error);
      if (!res.headersSent) send(res,error.status || 500,{error:error.status ? error.message : '服务暂不可用'});
    }
  });
  server.on('close', () => { clearInterval(sweep); store.close(); });  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const demo = process.env.DEMO_BILLING === '1';
  const host = process.env.HOST || '127.0.0.1';
  if (demo && !['127.0.0.1','::1'].includes(host)) throw new Error('禁止对网络开放演示结算');
  const port = Number(process.env.PORT || 8000);
  const { openModelConfig } = await import('./model-config.mjs');  const dataDir = process.env.DATA_DIR || fileURLToPath(new URL('./data', import.meta.url));
  const dbPath = process.env.DB_PATH || resolve(dataDir, 'account.sqlite');
  // Encrypts provider credentials at rest. Keep this file on the same volume and
  // never copy the database without it.
  const keyFile = process.env.MODEL_KEY_FILE || resolve(dataDir, 'model-config.key');
  // Endpoints must be HTTPS (or loopback HTTP) so a provider key never travels in
  // cleartext. A box whose gateway only speaks plain HTTP on a LAN address has to
  // say so explicitly, and is told at boot what it just gave up.
  const allowInsecureModelUrl = process.env.ALLOW_INSECURE_MODEL_URL === '1';
  if (allowInsecureModelUrl) {
    console.warn('[model-config] ALLOW_INSECURE_MODEL_URL=1：模型接口允许明文 HTTP，密钥会以明文过网');
  }
  const store = openStore(dbPath);
  const modelConfig = openModelConfig(store.database(), { keyFile, allowInsecureUrl: allowInsecureModelUrl });
  // Mail delivers the registration code; without SMTP the site says so instead of
  // pretending sign-up works.
  const mailer = openMailer({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 465),
    user: process.env.SMTP_USER, pass: process.env.SMTP_PASS,
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
  });
  const verifyCodes = openVerifyCodes({ db: store.database(),
    keyFile: process.env.EMAIL_CODE_KEY_FILE || resolve(dataDir, 'email-codes.key') });
  const publicOrigin = process.env.PUBLIC_ORIGIN || `http://127.0.0.1:${port}`;
  const publicOriginAliases = (process.env.PUBLIC_ORIGIN_ALIASES || '').split(',').map(v => v.trim()).filter(Boolean);
  const payments = openPayments({
    store, packs, baseUrl: publicOrigin,
    pid: process.env.PAY_PID || '', key: process.env.PAY_KEY || '',
    gateway: process.env.PAY_GATEWAY || 'https://zpayz.cn',
  });
  // 「付了款没到账」的第一现场：这一行把商户号、我们发出的回调地址和网关打出来，
  // 直接和易支付面板里配的回调地址对一眼就知道是不是没配/配错。（密钥永不打印）
  if (payments.enabled) {
    console.log(`[payments] 商户号=${process.env.PAY_PID} 网关=${process.env.PAY_GATEWAY || 'https://zpayz.cn'}`);
    console.log(`[payments] 回调地址=${payments.notify_url} 回跳地址=${payments.return_url}`);
  } else {
    console.warn('[payments] 未配置 PAY_PID / PAY_KEY：在线充值关闭');
  }
  const server = makeServer({ dbPath, store, origin: publicOrigin, originAliases: publicOriginAliases, payments, mailer, verifyCodes,
    demo, allowRegistration: demo || process.env.ALLOW_REGISTRATION !== '0',
    assetsDir: resolve(dataDir, 'assets'),
    signingKeyFile: process.env.ASSET_LINK_KEY_FILE || resolve(dataDir, 'asset-links.key'), modelConfig });
  server.listen(port,host,() => console.log(`Account server: ${host}:${port} (${demo ? 'demo' : 'payments disabled'})`));
  for (const signal of ['SIGTERM','SIGINT']) process.on(signal,() => server.close());
}
