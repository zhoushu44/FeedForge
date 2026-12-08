// Sign-in and sign-up share one document because both routes serve this page.
// The tab follows the path, and every request carries the session cookie.
const $ = id => document.getElementById(id);
const notice = $('notice');
const loginForm = $('login-form');
const registerForm = $('register-form');
const tabLogin = $('tab-login');
const tabRegister = $('tab-register');
const sendCode = $('send-code');
const emailHint = $('email-hint');
const registerEmail = registerForm.elements.email;

// Sign-up only accepts the mailboxes the code can actually reach from our single
// QQ sender. The list and the wording come from /api/billing/config; the values
// below are only the stand-in used when that request fails.
let allowedDomains = ['qq.com', 'foxmail.com', '163.com', '126.com', 'yeah.net', 'sina.com', 'sohu.com', 'gmail.com', 'googlemail.com'];
let domainHint = '注册仅支持 QQ 邮箱、Foxmail、163、126、Yeah、新浪、搜狐、Gmail，请更换常用邮箱后再试';

// Same rule as the server: 'qq.com' also covers 'vip.qq.com', but 'qq.com.evil.net'
// does not, because the dot is part of the test.
const domainOf = value => {
  const at = value.lastIndexOf('@');
  return at < 0 ? '' : value.slice(at + 1).trim().toLowerCase();
};
const domainAllowed = host => !allowedDomains.length
  || allowedDomains.some(domain => host === domain || host.endsWith('.' + domain));
const cleanEmail = value => value.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/＠/g, '@').trim().replace(/\.+$/, '');
// One message for every problem a user can fix before sending: the caller shows
// it in the notice area and, for the domain case, right under the field.
function emailProblem(raw) {
  const email = cleanEmail(raw);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return '请填写有效邮箱';
  return domainAllowed(domainOf(email)) ? '' : domainHint;
}
function showEmailHint(message) {
  emailHint.textContent = message || '';
  emailHint.className = message ? 'hint is-error' : 'hint';
}

// 注册礼按服务端配置显示：关掉赠送（0 点）时整条不出现，不让页面对不上实际到账。
function applyGift(config) {
  const box = $('register-gift');
  if (!box) return;
  const points = Number(config.signup_bonus_points) || 0;
  const sets = Number.isInteger(config.signup_bonus_sets) ? config.signup_bonus_sets : 0;
  if (!(points > 0) || !(sets > 0)) return;
  for (const node of box.querySelectorAll('[data-gift="points"]')) node.textContent = String(points);
  for (const node of box.querySelectorAll('[data-gift="sets"]')) node.textContent = String(sets);
  box.classList.remove('gone');
}

let countdown = null;

function say(message, kind) {
  notice.textContent = message || '';
  notice.className = `notice ${kind || ''}`.trim();
}

async function call(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  let payload = {};
  try { payload = await response.json(); } catch {}
  if (!response.ok) throw new Error(payload.error || '请求失败，请稍后再试');
  return payload;
}

function busy(button, on, label) {
  if (!button) return;
  button.disabled = on;
  if (on) { button.dataset.label = button.textContent; button.textContent = label || '处理中…'; }
  else if (button.dataset.label) button.textContent = button.dataset.label;
}

function showTab(name, push) {
  const isLogin = name === 'login';
  // 显隐与高亮都挂在 body[data-auth-mode] 上：服务端已经按路由写好了初值，
  // 这里只负责切页时同步，避免直接动 hidden 造成状态两处不一致。
  document.body.dataset.authMode = isLogin ? 'login' : 'register';
  tabLogin.setAttribute('aria-selected', String(isLogin));
  tabRegister.setAttribute('aria-selected', String(!isLogin));
  document.title = `${isLogin ? '登录' : '注册'} · 搜推图文`;
  say('');
  if (push) history.replaceState(null, '', isLogin ? '/login' : '/register');
  (isLogin ? loginForm : registerForm).querySelector('input')?.focus();
}

tabLogin.addEventListener('click', () => showTab('login', true));
tabRegister.addEventListener('click', () => showTab('register', true));
tabLogin.addEventListener('keydown', event => { if (event.key === 'ArrowRight') { showTab('register', true); tabRegister.focus(); } });
tabRegister.addEventListener('keydown', event => { if (event.key === 'ArrowLeft') { showTab('login', true); tabLogin.focus(); } });

// Warn about an unsupported suffix as soon as the field loses focus, before the
// user spends a send-code click on it. Typing is left alone: a half-typed 'qq.c'
// would otherwise flash red on every keystroke.
registerEmail.addEventListener('blur', () => {
  const problem = emailProblem(registerEmail.value);
  showEmailHint(problem === '请填写有效邮箱' ? '' : problem);
});
registerEmail.addEventListener('input', () => {
  if (!registerEmail.value.trim() || !emailProblem(registerEmail.value)) showEmailHint('');
});

function startCountdown(seconds) {
  let left = Math.max(1, Number(seconds) || 60);
  clearInterval(countdown);
  sendCode.disabled = true;
  sendCode.textContent = `剩余 ${left} 秒`;
  countdown = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(countdown);
      sendCode.disabled = false;
      sendCode.textContent = '重新发送';
      return;
    }
    sendCode.textContent = `剩余 ${left} 秒`;
  }, 1000);
}

sendCode.addEventListener('click', async () => {
  const problem = emailProblem(registerEmail.value);
  if (problem) { say(problem, 'error'); showEmailHint(problem === '请填写有效邮箱' ? '' : problem); registerEmail.focus(); return; }
  busy(sendCode, true, '发送中…');
  try {
    const result = await call('/api/auth/code', { email: cleanEmail(registerEmail.value) });
    say('验证码已发送，请查收邮箱（含垃圾箱）。', 'ok');
    startCountdown(result.cooldown);
  } catch (error) {
    say(error.message, 'error');
    if (/已注册/.test(error.message)) showTab('login', true);
    busy(sendCode, false);
  }
});

loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  const email = cleanEmail(loginForm.elements.email.value);
  const password = loginForm.elements.password.value;
  if (!email || !password) { say('请填写邮箱和密码', 'error'); return; }
  const button = loginForm.querySelector('button[type=submit]');
  busy(button, true, '登录中…');
  try {
    await call('/api/auth/login', { email, password });
    loginForm.elements.password.value = '';
    location.href = '/console';
  } catch (error) {
    say(error.message, 'error');
    loginForm.elements.password.value = '';
    busy(button, false);
  }
});

registerForm.addEventListener('submit', async event => {
  event.preventDefault();
  const email = cleanEmail(registerEmail.value);
  const code = registerForm.elements.code.value.trim();
  const password = registerForm.elements.password.value;
  const problem = emailProblem(email);
  if (problem) { say(problem, 'error'); showEmailHint(problem === '请填写有效邮箱' ? '' : problem); registerEmail.focus(); return; }
  if (!/^\d{6}$/.test(code)) { say('验证码是 6 位数字', 'error'); return; }
  if (password.length < 8) { say('密码至少 8 位', 'error'); return; }
  const button = registerForm.querySelector('button[type=submit]');
  busy(button, true, '注册中…');
  try {
    await call('/api/auth/register', { email, code, password });
    registerForm.elements.password.value = '';
    location.href = '/console';
  } catch (error) {
    say(error.message, 'error');
    registerForm.elements.password.value = '';
    busy(button, false);
  }
});

async function main() {
  const year = $('year');
  if (year) year.textContent = String(new Date().getFullYear());
  showTab(location.pathname === '/register' ? 'register' : 'login', false);

  try {
    const me = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' });
    if (me.ok) { location.replace('/console'); return; }
  } catch {}

  try {
    const response = await fetch('/api/billing/config', { cache: 'no-store' });
    if (response.ok) {
      const config = await response.json();
      // Empty list means the server does not restrict domains; keep it empty so
      // the form stops warning about a suffix the backend would accept.
      if (Array.isArray(config.email_domains)) allowedDomains = config.email_domains.map(domain => String(domain).toLowerCase());
      if (typeof config.email_domain_hint === 'string' && config.email_domain_hint) domainHint = config.email_domain_hint;
      applyGift(config);
      if (config.allowRegistration === false) {
        tabRegister.disabled = true;
        tabRegister.title = '当前未开放注册';
        if (location.pathname === '/register') {
          showTab('login', true);
          say('当前网站未开放自助注册，请联系管理员开通。', 'info');
        }
      }
    }
  } catch {}
}

main();
