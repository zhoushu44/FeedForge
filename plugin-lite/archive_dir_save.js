'use strict';
// 生成文件保存目录：让用户自己选一个文件夹，选过之后生成图/视频直接写到那个目录，
// 不再走「浏览器下载目录」。没选过（或授权失效）就老老实实回落到 chrome.downloads。
//
// 句柄存在扩展自己的 IndexedDB 里（FileSystemDirectoryHandle 可结构化克隆），
// chrome.storage.local 只存一个「目录名 + 是否启用」用于界面显示和快速判断。
// 这个文件同时被 service worker（importScripts）和设置页（<script>）加载。
(() => {
  const DB_NAME = 'soutuiArchiveDir';
  const STORE = 'handles';
  const KEY = 'dir';
  const FLAGS = ['archiveDirCustom', 'archiveDirName'];

  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function withStore(mode, run) {
    return openDb().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      let result;
      try { result = run(store); } catch (error) { reject(error); return; }
      tx.oncomplete = () => resolve(result && 'result' in result ? result.result : result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }));
  }

  async function getHandle() {
    try {
      const handle = await withStore('readonly', store => store.get(KEY));
      return handle || null;
    } catch (_) { return null; }
  }

  async function setHandle(handle) {
    await withStore('readwrite', store => store.put(handle, KEY));
    const name = handle && handle.name ? handle.name : '';
    await chrome.storage.local.set({ archiveDirCustom: !!handle, archiveDirName: name });
    return name;
  }

  async function clearHandle() {
    await withStore('readwrite', store => store.delete(KEY));
    await chrome.storage.local.set({ archiveDirCustom: false, archiveDirName: '' });
  }

  // 浏览器重启后权限可能回到 'prompt'；设置页可以再问一次（需要用户手势），
  // service worker 里没法弹授权框，只能返回 false 然后回落到下载目录。
  async function hasWritePermission(handle, request) {
    if (!handle || typeof handle.queryPermission !== 'function') return true;
    const options = { mode: 'readwrite' };
    const state = await handle.queryPermission(options);
    if (state === 'granted') return true;
    if (!request || typeof handle.requestPermission !== 'function') return false;
    return (await handle.requestPermission(options)) === 'granted';
  }

  async function directoryFor(root, parts) {
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    return dir;
  }

  // 按 chrome.downloads 的 filename 语义（"a/b/c.png"）逐级建目录再落盘。
  async function writeFile(filename, data) {
    const handle = await getHandle();
    if (!handle || !(await hasWritePermission(handle, false))) return false;
    const parts = String(filename || '').split('/').filter(Boolean);
    const name = parts.pop();
    if (!name) return false;
    const dir = await directoryFor(handle, parts);
    const file = await dir.getFileHandle(name, { create: true });
    const writable = await file.createWritable();
    try {
      await writable.write(data);
    } finally {
      await writable.close();
    }
    return true;
  }

  async function downloadToDir(opts) {
    const record = await chrome.storage.local.get(['archiveDirCustom']);
    if (!record.archiveDirCustom) return false;
    const response = await fetch(opts.url);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return writeFile(opts.filename, await response.blob());
  }

  // background.js 里的下载口统一走这里：能写进用户选的目录就写，否则回落原生下载。
  const nativeDownload = (opts, callback) => chrome.downloads.download(opts, callback);

  function archiveDownload(opts, callback) {
    downloadToDir(opts)
      .then(written => {
        if (!written) { nativeDownload(opts, callback); return; }
        if (typeof callback === 'function') { try { callback(); } catch (_) {} }
      })
      .catch(error => {
        console.warn('[archive] 写入自选目录失败，回退到下载目录：' + (error && error.message));
        nativeDownload(opts, callback);
      });
  }

  const api = { KEYS: FLAGS, getHandle, setHandle, clearHandle, hasWritePermission, writeFile, downloadToDir };
  if (typeof self !== 'undefined') { self.ArchiveDir = api; self._archiveDownload = archiveDownload; }
  if (typeof window !== 'undefined') { window.ArchiveDir = api; }
})();
