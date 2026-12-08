(() => {
  const name = document.getElementById('platformAccountName');
  if (!name) return;
  const balance = document.getElementById('platformAccountBalance');
  const status = document.getElementById('platformAccountStatus');
  const open = document.getElementById('platformAccountOpen');
  const refresh = document.getElementById('platformAccountRefresh');
  const prices = document.getElementById('platformAccountPrices');
  const signOut = document.getElementById('platformAccountSignOut');
  const independent = !!globalThis.soutuiAccountOrigin?.();
  // 旧模式（未配置账号服务源）完全没有登录表单：面板继续走 GET_BALANCE，
  // 不新增任何请求。
  const auth = independent ? setupAuth() : null;
  let signedOut = false;
  let requestId = 0;

  async function load() {
    const current = ++requestId;
    name.textContent = '正在读取账户';
    balance.textContent = '—';
    status.textContent = '';
    refresh.disabled = true;
    try {
      const account = await chrome.runtime.sendMessage({ type: independent ? 'SOUTUI_ACCOUNT_ME' : 'GET_BALANCE' });
      if (current !== requestId) return;
      signedOut = account?.code === 'NO_TOKEN';
      if (!account?.ok) throw new Error(signedOut ? (account?.expired ? '登录已过期，请重新登录' : '请登录个人中心，同步账户信息') : account?.error || '账户读取失败，请重试');
      name.textContent = account.displayName || account.account || '已登录账户';
      balance.textContent = account.unlimited ? '不限' : String(account.balance ?? '—');
      open.textContent = '前往个人中心';
      showPrices();
      renderAuth(true);
    } catch (error) {
      if (current !== requestId) return;
      name.textContent = signedOut ? '未登录' : '暂时无法读取账户';
      status.textContent = independent && !signedOut ? '账户读取失败，请重试' : error.message;
      open.textContent = signedOut ? '登录账户' : '前往个人中心';
      if (prices) prices.textContent = '';
      // 只有确认是「没令牌」时才展开登录表单；网络抖动不把用户踢回登录框。
      if (signedOut) renderAuth(false);
    } finally {
      if (current === requestId) refresh.disabled = false;
    }
  }

  // 已登录：展示账户 + 退出登录；未登录：卡片内直接展开表单。
  function renderAuth(signedIn) {
    if (!auth) return;
    auth.panel.hidden = signedIn;
    if (signOut) signOut.hidden = !signedIn;
  }

  // 每次执行会扣多少点，由服务器按能力下发；未启用的能力不展示。
  const priceLabels = { chat: '对话', image: '生图', video: '视频' };
  async function showPrices() {
    if (!independent || !prices) return;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'SOUTUI_ACCOUNT_CAPABILITIES' });
      if (!result?.ok) { prices.textContent = ''; return; }
      const parts = Object.entries(result.prices).map(([kind, points]) => `${priceLabels[kind] || kind} ${points} 点/次`);
      prices.textContent = parts.length ? `每次扣费：${parts.join('　')}` : '服务端尚未启用付费能力';
    } catch {
      prices.textContent = '';
    }
  }

  open.addEventListener('click', async () => {
    try {
      const result = await chrome.runtime.sendMessage(independent ? { type: 'SOUTUI_ACCOUNT_OPEN' } : { type: 'OPEN_PLATFORM_TAB', path: signedOut ? '/#login' : '/' });
      if (independent && !result?.ok) status.textContent = '无法打开个人中心，请重试';
    } catch {
      status.textContent = '无法打开个人中心，请重试';
    }
  });
  refresh.addEventListener('click', load);
  window.addEventListener('focus', load);
  if (!independent) chrome.cookies.onChanged.addListener(({ cookie }) => { if (cookie.name === 'ps_token') load(); });
  if (independent && signOut) {
    signOut.addEventListener('click', async () => {
      signOut.disabled = true;
      try { await chrome.runtime.sendMessage({ type: 'SOUTUI_ACCOUNT_SIGNOUT' }); } catch {}
      signOut.disabled = false;
      await load();
      auth?.notify('已退出登录', 'success');
    });
  }
  load();

  /* ------------------------------------------------------------------------ */
  /* 邮箱登录 / 验证码注册表单                                                  */
  /* ------------------------------------------------------------------------ */
  function setupAuth() {
    const panel = document.getElementById('soutuiAuthPanel');
    if (!panel) return null;
    const loginForm = document.getElementById('soutuiAuthLoginForm');
    const registerForm = document.getElementById('soutuiAuthRegisterForm');
    const tabLogin = document.getElementById('soutuiAuthTabLogin');
    const tabRegister = document.getElementById('soutuiAuthTabRegister');
    const notice = document.getElementById('soutuiAuthStatus');
    const loginEmail = document.getElementById('soutuiLoginEmail');
    const loginPassword = document.getElementById('soutuiLoginPassword');
    const loginSubmit = document.getElementById('soutuiLoginSubmit');
    const registerEmail = document.getElementById('soutuiRegisterEmail');
    const registerEmailHint = document.getElementById('soutuiRegisterEmailHint');
    const registerCode = document.getElementById('soutuiRegisterCode');
    const registerPassword = document.getElementById('soutuiRegisterPassword');
    const registerSubmit = document.getElementById('soutuiRegisterSubmit');
    const sendCode = document.getElementById('soutuiRegisterSendCode');
    if (!loginForm || !registerForm) return null;
    let timer = 0;

    function notify(text, tone) {
      if (!notice) return;
      notice.textContent = text || '';
      notice.classList.toggle('is-error', tone === 'error');
      notice.classList.toggle('is-success', tone === 'success');
    }

    function selectTab(register) {
      tabLogin?.setAttribute('aria-selected', String(!register));
      tabRegister?.setAttribute('aria-selected', String(register));
      loginForm.hidden = register;
      registerForm.hidden = !register;
      notify('');
      showEmailHint('');
      (register ? registerEmail : loginEmail)?.focus();
    }

    function busy(button, working, text) {
      if (!button) return;
      button.disabled = working;
      button.textContent = text;
    }

    // 密码只在内存里走一次：提交后立刻清空输入框，不落 storage、不写日志、不回显。
    const wipe = input => { if (input) input.value = ''; };

    // 注册只收常用邮箱。服务端才是权威（还会按部署配置变化），这里只在失焦时提前
    // 说明一句；判断只用于提示，判错也不会挡住服务端允许的地址。
    const allowedEmailDomains = ['qq.com', 'foxmail.com', '163.com', '126.com', 'yeah.net', 'sina.com', 'sohu.com', 'gmail.com', 'googlemail.com'];
    const emailDomainHint = '仅支持 QQ / Foxmail / 163 / 126 / Yeah / 新浪 / 搜狐 / Gmail 邮箱，其他域名收不到验证码';
    // 后缀匹配：qq.com 也含 vip.qq.com，但 qq.com.evil.net 不算。
    const domainUnsupported = value => {
      const text = String(value || '');
      const at = text.lastIndexOf('@');
      const host = at < 0 ? '' : text.slice(at + 1).trim().toLowerCase();
      if (!host.includes('.')) return false;
      return !allowedEmailDomains.some(domain => host === domain || host.endsWith('.' + domain));
    };
    function showEmailHint(message) {
      if (!registerEmailHint) return;
      registerEmailHint.textContent = message || '';
      registerEmailHint.classList.toggle('is-error', Boolean(message));
    }

    async function ask(type, fields) {
      try {
        const result = await chrome.runtime.sendMessage({ type, ...fields });
        return result && typeof result === 'object'
          ? result
          : { ok: false, error: '插件后台没有响应，请刷新页面后重试' };
      } catch {
        return { ok: false, error: '插件后台没有响应，请刷新页面后重试' };
      }
    }

    function countdown(seconds) {
      if (!sendCode) return;
      let remaining = Math.max(1, Math.min(3600, Math.floor(seconds) || 60));
      clearInterval(timer);
      const tick = () => {
        if (remaining <= 0) {
          clearInterval(timer);
          timer = 0;
          sendCode.disabled = false;
          sendCode.textContent = '重新发送';
          return;
        }
        sendCode.disabled = true;
        sendCode.textContent = `剩余 ${remaining} 秒`;
        remaining -= 1;
      };
      tick();
      timer = setInterval(tick, 1000);
    }

    tabLogin?.addEventListener('click', () => selectTab(false));
    tabRegister?.addEventListener('click', () => selectTab(true));

    // 失焦时提示；输入过程中不打扰（半截的 qq.c 不该一直标红）。
    registerEmail?.addEventListener('blur', () => showEmailHint(domainUnsupported(registerEmail.value) ? emailDomainHint : ''));
    registerEmail?.addEventListener('input', () => { if (!domainUnsupported(registerEmail.value)) showEmailHint(''); });

    loginForm.addEventListener('submit', async event => {
      event.preventDefault();
      const email = String(loginEmail?.value || '').trim();
      const password = String(loginPassword?.value || '');
      if (!email || !password) { notify('请填写邮箱和密码', 'error'); return; }
      notify('');
      busy(loginSubmit, true, '登录中…');
      const result = await ask('SOUTUI_ACCOUNT_LOGIN', { email, password });
      wipe(loginPassword);
      busy(loginSubmit, false, '登录');
      if (!result.ok) { notify(result.error || '登录失败，请稍后重试', 'error'); return; }
      notify('登录成功', 'success');
      await load();
    });

    registerForm.addEventListener('submit', async event => {
      event.preventDefault();
      const email = String(registerEmail?.value || '').trim();
      const code = String(registerCode?.value || '').trim();
      const password = String(registerPassword?.value || '');
      if (!email) { notify('请填写有效邮箱', 'error'); return; }
      if (!/^\d{6}$/.test(code)) { notify('请输入 6 位数字验证码', 'error'); return; }
      if (password.length < 8) { notify('请填写至少 8 位密码', 'error'); return; }
      notify('');
      busy(registerSubmit, true, '注册中…');
      const result = await ask('SOUTUI_ACCOUNT_REGISTER', { email, code, password });
      wipe(registerPassword);
      busy(registerSubmit, false, '注册并登录');
      if (!result.ok) { notify(result.error || '注册失败，请稍后重试', 'error'); return; }
      wipe(registerCode);
      clearInterval(timer);
      timer = 0;
      if (sendCode) { sendCode.disabled = false; sendCode.textContent = '发送验证码'; }
      notify('注册成功，已登录', 'success');
      await load();
    });

    sendCode?.addEventListener('click', async () => {
      if (sendCode.disabled) return;
      const email = String(registerEmail?.value || '').trim();
      if (!email) { notify('请先填写邮箱', 'error'); registerEmail?.focus(); return; }
      notify('');
      busy(sendCode, true, '发送中…');
      const result = await ask('SOUTUI_ACCOUNT_CODE', { email });
      if (!result.ok) {
        busy(sendCode, false, '发送验证码');
        notify(result.error || '验证码发送失败，请稍后再试', 'error');
        return;
      }
      // 服务端给的 cooldown 优先，缺省 60 秒。
      const seconds = Number.isFinite(result.cooldown) && result.cooldown > 0 ? Math.round(result.cooldown) : 60;
      const minutes = Number.isFinite(result.expiresIn) && result.expiresIn > 0 ? Math.round(result.expiresIn / 60) : 10;
      notify(`验证码已发送，${minutes} 分钟内有效`, 'success');
      countdown(seconds);
      registerCode?.focus();
    });

    return { panel, notify };
  }
})();
