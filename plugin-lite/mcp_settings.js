(() => {
  'use strict';
  const token = document.getElementById('mcpBridgeToken');
  const enabled = document.getElementById('mcpBridgeEnabled');
  const status = document.getElementById('mcpBridgeStatus');
  const path = document.getElementById('mcpServerPath');
  const save = document.getElementById('mcpBridgeSave');
  const generate = document.getElementById('mcpBridgeGenerate');
  const copy = document.getElementById('mcpBridgeCopy');
  if (!token || !enabled || !status || !path || !save || !generate || !copy) return;
  // The browser cannot discover the installation's filesystem path; this default is for this installation.
  const defaultPath = 'E:/360MoveData/Users/Administrator/Desktop/搜推图文-自建版-plugin-lite-v15/mcp/server.js';
  function makeSecret() {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  async function persist() {
    const secret = token.value.trim();
    if (enabled.checked && secret.length < 32) throw new Error('连接密钥至少需要 32 个字符');
    await chrome.storage.local.set({mcpBridgeToken: secret, mcpBridgeEnabled: enabled.checked, mcpServerPath: path.value.trim()});
    const response = await chrome.runtime.sendMessage({type:'MCP_BRIDGE_CONFIG_CHANGED'});
    if (!response?.ok) throw new Error('设置已保存，但后台连接未能启动；请重新加载扩展');
  }
  chrome.storage.local.get(['mcpBridgeToken', 'mcpBridgeEnabled', 'mcpServerPath']).then(value => {
    token.value = value.mcpBridgeToken || '';
    enabled.checked = value.mcpBridgeEnabled === true;
    path.value = value.mcpServerPath || defaultPath;
  }).catch(() => { status.textContent = '读取失败'; });
  generate.addEventListener('click', () => {
    if (token.value && !confirm('生成新密钥会使旧的 MCP 配置失效，确定继续吗？')) return;
    token.value = makeSecret();
    status.textContent = '已生成新密钥；请保存并重新复制配置。';
  });
  save.addEventListener('click', async () => {
    try { await persist(); status.textContent = enabled.checked ? '已保存；MCP 服务运行时自动连接' : '已关闭'; }
    catch (e) { status.textContent = e.message || '保存失败'; }
  });
  copy.addEventListener('click', async () => {
    try {
      if (!path.value.trim()) throw new Error('请先填写 MCP 服务文件的绝对路径');
      if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(path.value.trim())) throw new Error('MCP 服务文件路径必须是绝对路径');
      if (!token.value.trim()) token.value = makeSecret();
      if (token.value.trim().length < 32) throw new Error('连接密钥至少需要 32 个字符');
      enabled.checked = true;
      await persist();
      const config = {mcpServers:{'soutui-status':{command:'node',args:[path.value.trim()],env:{SOUTUI_MCP_TOKEN:token.value.trim()}}}};
      await navigator.clipboard.writeText(JSON.stringify(config, null, 2));
      status.textContent = '已保存并复制配置，请粘贴到 AI 客户端的 MCP 配置中。';
    } catch (e) { status.textContent = (e.message || '复制失败') + '；请检查剪贴板权限和设置。'; }
  });
})();
