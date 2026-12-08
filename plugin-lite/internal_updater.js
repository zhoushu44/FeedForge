'use strict';
// 自动更新检查（轻量版）—— 2026-12-07 重建。这里原先是个 0 字节空文件，
// 后台 importScripts 了它却什么也没发生，导致「有新版」横幅永远不会出现。
//
// 能力边界（别指望它做它做不到的事）：
//   1) 以「加载已解压的扩展程序」方式装的扩展，Chrome 没有原生自动更新，
//      chrome.runtime.requestUpdateCheck() 对它们无效，manifest 也没有 update_url；
//   2) MV3 扩展没有文件系统权限，不能覆盖自己的文件，所以「换文件」这一步
//      必须由用户（解压覆盖 + 点重新加载）或本机程序来做。
// 所以本模块只负责三件事：查版本 → 挂红点/横幅 → 一键把新包下载下来。
// 真正的静默升级要么走原生 CRX + update_url + 注册表策略，要么加本机更新器。
//
// 服务端契约（account-server/server.mjs 已实现，无需改动）：
//   GET {origin}/api/version  ->  { version, size, notes, available }
//   GET {origin}/download/plugin.zip
(() => {
  const ALARM = 'soutui-update-check';
  const STORE_KEY = 'soutuiUpdateInfo';
  const CHECK_MINUTES = 360;            // 6 小时一次；MV3 的 alarm 会把 <1min 夹到 1min
  const FETCH_TIMEOUT_MS = 8000;
  const MAX_NOTES = 300;

  function currentVersion() {
    try { return String(chrome.runtime.getManifest().version || ''); } catch { return ''; }
  }

  // 与 version_compare.js 同语义的本地实现：background.js 里 version_compare.js
  // 比本文件晚 importScripts，模块顶层不能假设 isNewer 已经存在。
  function parseVersion(value) {
    if (typeof value !== 'string') return null;
    const parts = value.trim().split('.');
    if (!parts.length || parts[0] === '') return null;
    const out = [];
    for (const part of parts) {
      if (!/^\d+$/.test(part)) return null;
      out.push(parseInt(part, 10));
    }
    return out;
  }

  function isNewer(candidate, base) {
    const a = parseVersion(candidate);
    const b = parseVersion(base);
    if (!a || !b) return false;
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i += 1) {
      const x = a[i] || 0;
      const y = b[i] || 0;
      if (x > y) return true;
      if (x < y) return false;
    }
    return false;
  }

  // 账号服务地址由 account_service_config.js 提供（background_mcp_loader.js 里先加载），
  // 留空表示这套自建服务没启用 —— 那就整个模块安静地什么都不做。
  function origin() {
    try {
      return typeof globalThis.soutuiAccountOrigin === 'function' ? globalThis.soutuiAccountOrigin() : '';
    } catch { return ''; }
  }

  function timeoutSignal(ms) {
    try { if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) return AbortSignal.timeout(ms); } catch {}
    try {
      const controller = new AbortController();
      setTimeout(() => { try { controller.abort(); } catch {} }, ms);
      return controller.signal;
    } catch { return undefined; }
  }

  async function fetchLatest() {
    const base = origin();
    if (!base) return { error: 'no-origin' };
    let res;
    try {
      res = await fetch(base + '/api/version', {
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: timeoutSignal(FETCH_TIMEOUT_MS)
      });
    } catch (error) {
      return { error: (error && error.name) || 'network' };
    }
    if (!res.ok) return { error: 'http-' + res.status };
    let body;
    try { body = await res.json(); } catch { return { error: 'bad-json' }; }
    if (!body || typeof body.version !== 'string' || !parseVersion(body.version)) return { error: 'bad-payload' };
    const size = Number(body.size);
    return {
      version: body.version.trim(),
      size: Number.isFinite(size) && size > 0 ? size : 0,
      notes: typeof body.notes === 'string' ? body.notes.slice(0, MAX_NOTES) : '',
      published: body.available !== false
    };
  }

  function updateBadge(info) {
    const on = Boolean(info && info.available);
    try {
      const color = chrome.action.setBadgeBackgroundColor({ color: '#d32f2f' });
      const text = chrome.action.setBadgeText({ text: on ? '新' : '' });
      // MV3 这些 API 返回 Promise：setBadge* 在没有可用窗口时会 reject，
      // 不接住就是一条无人处理的 rejection 噪音。
      if (color && typeof color.catch === 'function') color.catch(() => {});
      if (text && typeof text.catch === 'function') text.catch(() => {});
    } catch {}
  }

  async function readStored() {
    try { return (await chrome.storage.local.get(STORE_KEY))[STORE_KEY] || null; } catch { return null; }
  }

  async function refresh(reason) {
    const current = currentVersion();
    const next = {
      current, checkedAt: Date.now(), reason: reason || '',
      latest: null, size: 0, notes: '', available: false, error: ''
    };
    const latest = await fetchLatest();
    if (latest.error) {
      next.error = latest.error;
    } else {
      next.latest = latest.version;
      next.size = latest.size;
      next.notes = latest.notes;
      // 服务端包还没发布（available:false）时不算有新版，否则会推着用户去下一个 404。
      next.available = latest.published && isNewer(latest.version, current);
    }
    // 网络抖一下就抹掉「有新版」会把横幅闪没；保留上一次的结论，只更新检查时间。
    if (next.error) {
      const prev = await readStored();
      if (prev && prev.available) {
        try {
          await chrome.storage.local.set({
            [STORE_KEY]: Object.assign({}, prev, { current, checkedAt: Date.now(), stale: true })
          });
        } catch {}
        updateBadge(prev);
        return prev;
      }
    }
    try { await chrome.storage.local.set({ [STORE_KEY]: next }); } catch {}
    updateBadge(next);
    return next;
  }

  async function download() {
    const base = origin();
    if (!base) return { ok: false, error: 'no-origin' };
    const info = await readStored();
    const version = (info && info.latest) || currentVersion() || 'latest';
    try {
      const id = await chrome.downloads.download({
        url: base + '/download/plugin.zip',
        filename: 'soutui-plugin-' + version + '.zip',
        saveAs: false,
        conflictAction: 'uniquify'
      });
      return { ok: true, id, version };
    } catch (error) {
      return { ok: false, error: (error && error.message) || 'download-failed' };
    }
  }

  try {
    chrome.alarms.create(ALARM, { periodInMinutes: CHECK_MINUTES });
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === ALARM) void refresh('alarm').catch(() => {});
    });
  } catch (error) {
    console.warn('[update] alarm 注册失败：', error && error.message);
  }

  try {
    chrome.runtime.onMessage.addListener((message, sender, respond) => {
      if (!message || typeof message.type !== 'string') return undefined;
      if (message.type === 'SOUTUI_UPDATE_STATUS') {
        refresh('panel').then(respond, () => respond({ error: 'update-check-failed' }));
        return true;
      }
      if (message.type === 'SOUTUI_UPDATE_DOWNLOAD') {
        download().then(respond, () => respond({ ok: false, error: 'download-failed' }));
        return true;
      }
      return undefined;
    });
  } catch (error) {
    console.warn('[update] onMessage 注册失败：', error && error.message);
  }

  try { chrome.runtime.onStartup.addListener(() => { void refresh('startup'); }); } catch {}
  try {
    chrome.runtime.onInstalled.addListener((details) => {
      void refresh('installed:' + ((details && details.reason) || ''));
    });
  } catch {}

  // service worker 每次唤醒都会重跑这个文件；没必要为此每次打一次网络。
  // 30 分钟内查过就复用上次结论（徽标重启浏览器会丢，所以仍要重挂一次）。
  const MIN_GAP_MS = 30 * 60 * 1000;

  async function bootRefresh() {
    const prev = await readStored();
    if (prev) {
      updateBadge(prev);
      const fresh = Number.isFinite(prev.checkedAt) && Date.now() - prev.checkedAt < MIN_GAP_MS;
      // 版本号变了（用户刚覆盖了新文件）必须立刻重算，否则会一直显示「有新版」。
      if (fresh && prev.current === currentVersion()) return prev;
    }
    return refresh('boot');
  }

  void bootRefresh().catch(() => {});
})();
