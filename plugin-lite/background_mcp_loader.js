'use strict';
importScripts('account_service_config.js', 'account_service_bg.js');
// 生成文件保存目录：要在 background.js 之前加载，它提供的 _archiveDownload 会被
// background.js 里的下载口直接调用（未选目录时等价于原生 chrome.downloads）。
// 用 try/catch 包住：万一这个模块加载失败，也不能把整个 service worker 拖死。
try { importScripts('archive_dir_save.js'); } catch (error) {
  console.warn('[archive-dir] 保存目录模块未加载，继续用下载目录：', error && error.message);
}
importScripts('background.js');
// Loaded after background.js, which ends with importScripts('local_ai_patch.js'),
// so these PlatformClient overrides land last and win. With no account origin
// configured the bridge is a no-op and the local patch keeps working.
importScripts('server_ai_bridge.js');
importScripts('mcp_bridge.js');
importScripts('dev_reload_notice.js');
