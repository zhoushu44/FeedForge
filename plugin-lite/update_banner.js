'use strict';
// 面板顶部「有新版」横幅的渲染器。
// 分工：internal_updater.js（后台）负责查版本并把结论写进
// chrome.storage.local.soutuiUpdateInfo；本文件只负责把它画出来。
// 后台没数据（离线 / 未配置账号服务地址 / 检查失败）时保持隐藏，
// 装饰性的东西绝不许把面板搞挂。
(() => {
  const STORE_KEY = 'soutuiUpdateInfo';
  const BANNER_ID = 'btnUpdateAvail';
  const HINT_ID = 'updateHint';
  const TEXT_SELECTOR = '.ub-text';

  let lastAvailable = false;

  function banner() {
    try { return document.getElementById(BANNER_ID); } catch { return null; }
  }

  function show(el) {
    el.style.display = '';
    el.hidden = false;
  }

  function hide(el) {
    el.style.display = 'none';
    el.hidden = true;
    el.title = '';
  }

  function render(info) {
    const el = banner();
    if (!el) return;
    lastAvailable = Boolean(info && info.available && info.latest);
    if (!lastAvailable) {
      hide(el);
      return;
    }
    const text = el.querySelector(TEXT_SELECTOR);
    if (text) text.textContent = `有新版 v${info.latest} 可以更新了`;
    el.title = [
      info.notes ? String(info.notes) : '',
      `当前 v${info.current || '?'} → 最新 v${info.latest}`
    ].filter(Boolean).join('\n');
    show(el);
  }

  async function paint() {
    try {
      const stored = await chrome.storage.local.get(STORE_KEY);
      render(stored[STORE_KEY]);
    } catch {
      // 读不到就当作「没有新版」，不抛错
    }
  }

  // 后台可能在面板已经打开之后才把结论写进来（网络慢），跟着存储变化重画。
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[STORE_KEY]) return;
      render(changes[STORE_KEY].newValue);
    });
  } catch {}

  // popup.js 里那套同名横幅的旧逻辑没有对应的后台实现（原来的更新模块是空的），
  // 它可能会在初始化时把横幅重置成隐藏。这里盯着 style 变化，只要结论仍是
  // 「有新版」就把它按回去 —— 不让两套逻辑打架导致横幅看不见。
  try {
    const el = banner();
    if (el && typeof MutationObserver === 'function') {
      new MutationObserver(() => {
        if (!lastAvailable) return;
        if (el.style.display === 'none') show(el);
      }).observe(el, { attributes: true, attributeFilter: ['style', 'hidden'] });
    }
  } catch {}

  async function openDownloadPage() {
    let base = '';
    try {
      base = typeof globalThis.soutuiAccountOrigin === 'function' ? globalThis.soutuiAccountOrigin() : '';
    } catch {}
    if (!base) return;
    try { await chrome.tabs.create({ url: base + '/download/plugin.zip' }); } catch {}
  }

  function showHint() {
    const hint = document.getElementById(HINT_ID);
    if (!hint) return;
    hint.hidden = false;
    hint.style.display = '';
  }

  function wire() {
    const el = banner();
    if (!el || el.dataset.soutuiUpdateWired === '1') return;
    el.dataset.soutuiUpdateWired = '1';
    // 捕获阶段 + stopImmediatePropagation 独占这个按钮：旧逻辑即使还绑着，
    // 也只会让同一件事做两遍（例如重复下载），这里直接把它拦掉。
    el.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      let result = null;
      try { result = await chrome.runtime.sendMessage({ type: 'SOUTUI_UPDATE_DOWNLOAD' }); } catch {}
      if (result && result.ok) {
        showHint();
        return;
      }
      // 后台下载没成（多半是后台还没醒、或账号服务地址没配）：兜底直接开下载页。
      await openDownloadPage();
      showHint();
    }, true);
  }

  function start() {
    wire();
    void paint();
    // popup.js 的异步初始化可能晚于本脚本，补几次重画兜住竞态。
    setTimeout(paint, 300);
    setTimeout(paint, 1200);
    // 打开面板顺手再查一次（后台会更新存储，上面的 onChanged 会重画）。
    try {
      const pending = chrome.runtime.sendMessage({ type: 'SOUTUI_UPDATE_STATUS' });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {}
  }

  try {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  } catch {
    // 任何异常都只影响这条横幅，不影响面板
  }
})();
