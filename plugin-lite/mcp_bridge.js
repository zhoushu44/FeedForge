(() => {
  'use strict';
  const URL_BASE = 'http://127.0.0.1:18977';
  const ALARM = 'soutui-mcp-poll';
  let polling = false;
  async function request(path, body, token) {
    const response = await fetch(URL_BASE + path, {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token},
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('MCP bridge HTTP ' + response.status);
    return response.json();
  }
  async function status() {
    const tabs = (await chrome.tabs.query({url:'https://qn.taobao.com/*'}))
      .filter(t => (t.url || '').startsWith('https://qn.taobao.com/home.htm/material-center/material-management'));
    if (!tabs.length) return {connected:true, status:'page_not_open', running:null};
    const found = [];
    for (const tab of tabs) {
      try {
        const s = await chrome.tabs.sendMessage(tab.id, {type:'GET_CONTENT_STATUS'}, {frameId:0});
        if (s && typeof s.running === 'boolean') found.push(s);
      } catch {}
    }
    if (!found.length) return {connected:true, status:'unknown', running:null};
    if (found.length > 1) return {connected:true, status:'multiple_tabs', running:null};
    const s = found[0];
    const stats = {};
    for (const k of ['attempted','succeeded','failed','skipped','processed','success']) {
      if (Number.isFinite(s.stats?.[k])) stats[k] = s.stats[k];
    }
    return {connected:true, status:s.running ? (s.paused ? 'paused' : 'running') : 'idle', running:s.running, paused:!!s.paused, draining:!!s.draining, stats};
  }
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const config = await chrome.storage.local.get(['mcpBridgeEnabled','mcpBridgeToken']);
      const token = String(config.mcpBridgeToken || '');
      if (!config.mcpBridgeEnabled || token.length < 32) return;
      const response = await request('/poll', {}, token);
      const job = response?.task;
      if (!job?.id || job.method !== 'status') return;
      const result = await status();
      await request('/result', {id:job.id, result}, token);
    } catch { /* 本地服务未运行或尚未配对；下次定时重试 */ }
    finally { polling = false; }
  }
  async function configure() {
    const c = await chrome.storage.local.get('mcpBridgeEnabled');
    if (c.mcpBridgeEnabled) {
      await chrome.alarms.create(ALARM, {periodInMinutes:0.5});
      await poll();
    } else await chrome.alarms.clear(ALARM);
  }
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) void poll(); });
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== 'MCP_BRIDGE_CONFIG_CHANGED' || sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(chrome.runtime.getURL('options.html'))) return false;
    configure().then(() => reply({ok:true}), () => reply({ok:false}));
    return true;
  });
  void configure();
})();
