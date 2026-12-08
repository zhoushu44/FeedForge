(() => {
  'use strict';
  const root = document.getElementById('openaiSettingsFields');
  const status = document.getElementById('openaiSettingsStatus');
  const save = document.getElementById('openaiSettingsSave');
  if (!root || !save) return;
  const fields = [
    { prefix: 'openaiChat', title: '对话模型', endpoint: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
    { prefix: 'openaiImage', title: '生图模型', endpoint: 'https://api.openai.com/v1', model: 'gpt-image-1' }
  ];
  for (const { prefix, title, endpoint, model } of fields) {
    const section = document.createElement('div');
    section.className = 'studio-ai-model';
    section.innerHTML = `<label style="display:block;font-weight:600;margin-bottom:10px"><input type="checkbox" id="${prefix}Enabled"> 启用自定义${title}</label>
      <label style="display:block;margin:8px 0">接口地址（Base URL）<input id="${prefix}BaseUrl" type="url" placeholder="${endpoint}" style="display:block;width:100%;box-sizing:border-box" autocomplete="off"></label>
      <label style="display:block;margin:8px 0">API Key<input id="${prefix}ApiKey" type="password" placeholder="sk-..." style="display:block;width:100%;box-sizing:border-box" autocomplete="off"></label>
      <label style="display:block;margin:8px 0">模型名称<input id="${prefix}Model" type="text" placeholder="${model}" style="display:block;width:100%;box-sizing:border-box" autocomplete="off"></label>`;
    root.appendChild(section);
  }
  const keys = fields.flatMap(({ prefix }) => ['Enabled', 'BaseUrl', 'ApiKey', 'Model'].map(k => prefix + k));
  chrome.storage.local.get(keys).then(values => {
    for (const key of keys) {
      const el = document.getElementById(key);
      if (el.type === 'checkbox') el.checked = values[key] === true;
      else el.value = values[key] || '';
    }
  }).catch(() => { status.textContent = '读取 AI 接口设置失败'; });
  save.addEventListener('click', async () => {
    const values = {};
    for (const { prefix, title } of fields) {
      const enabled = document.getElementById(prefix + 'Enabled').checked;
      values[prefix + 'Enabled'] = enabled;
      for (const name of ['BaseUrl', 'ApiKey', 'Model']) values[prefix + name] = document.getElementById(prefix + name).value.trim();
      if (enabled) {
        if (!values[prefix + 'BaseUrl'] || !values[prefix + 'ApiKey'] || !values[prefix + 'Model']) {
          status.textContent = `请完整填写${title}的地址、API Key 和模型名称`; return;
        }
        try {
          const url = new URL(values[prefix + 'BaseUrl']);
          if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error();
          if (url.username || url.password || url.search || url.hash) throw new Error();
        } catch { status.textContent = `${title}地址须为 HTTPS（本机可用 HTTP），且不能含凭证、查询参数或片段`; return; }
      }
    }
    try { await chrome.storage.local.set(values); status.textContent = 'AI 接口设置已保存，对新任务生效'; }
    catch { status.textContent = '保存失败，请重试'; }
  });
})();
