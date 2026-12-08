'use strict';
// 开发模式：监听服务运行时，源码变更自动重载；可能中断任务。
(() => {
  const ENDPOINT = 'http://127.0.0.1:18978/version';
  const ALARM = 'soutui-dev-change-check';
  const STORE = 'soutuiDevObservedRevision';
  let checking = false;
  async function check() {
    if (checking) return;
    checking = true;
    try {
      const response = await fetch(ENDPOINT, {
        cache: 'no-store', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.timeout(2000)
      });
      if (!response.ok) return;
      const body = await response.json();
      if (!body || body.protocol !== 'soutui-dev-notice-v1' || !/^[a-f0-9]{64}$/.test(body.revision)) return;
      const previous = (await chrome.storage.local.get(STORE))[STORE];
      if (previous === body.revision) return;
      await chrome.storage.local.set({[STORE]: body.revision});
      if (typeof previous !== 'string') return; // First connection establishes baseline.
      chrome.runtime.reload();
    } catch (_) {
      // Server not running, network error, malformed data, or missing permission:
      // fail closed, without affecting normal extension functionality.
    } finally { checking = false; }
  }
  chrome.alarms.create(ALARM, {periodInMinutes: 0.5});
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) void check(); });
  // 诊断：把 worker 里真实读到的版本号报给本地触发器
  try {
    fetch('http://127.0.0.1:18978/report?src=sw&v=' + encodeURIComponent(chrome.runtime.getManifest().version),
      { cache: 'no-store' }).catch(() => {});
  } catch (_) {}
  void check();
  setInterval(check, 3000); // opportunistic while the MV3 worker remains alive
})();
