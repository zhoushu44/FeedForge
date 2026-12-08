'use strict';
// 设置页「文件保存 · 目录」的交互：用 File System Access 让老板直接挑一个文件夹。
// 句柄存在 IndexedDB（archive_dir_save.js 里有同一套读写），这里只负责界面与授权。
(() => {
  const pick = document.getElementById('archiveDirPick');
  const reset = document.getElementById('archiveDirReset');
  const label = document.getElementById('archiveDirName');
  const status = document.getElementById('archiveDirStatus');
  const api = globalThis.ArchiveDir || self.ArchiveDir;
  if (!pick || !api) return;

  const say = (text, ok) => {
    if (!status) return;
    status.textContent = text || '';
    status.style.color = ok === false ? '#c0392b' : '';
  };

  const render = name => {
    if (!label) return;
    label.textContent = name ? `当前：${name}（生成的文件直接写进这个文件夹）` : '当前：浏览器下载目录（默认）';
  };

  (async () => {
    try {
      const record = await chrome.storage.local.get(['archiveDirName', 'archiveDirCustom']);
      render(record.archiveDirCustom ? (record.archiveDirName || '已选目录') : '');
      if (record.archiveDirCustom) {
        const handle = await api.getHandle();
        if (!handle) {
          // 句柄丢了（清过站点数据之类），把标记也清掉，避免界面骗人。
          await api.clearHandle();
          render('');
          say('之前的目录已经失效，请重新选择。', false);
        } else if (!(await api.hasWritePermission(handle, false))) {
          say('目录授权已过期，点「选择目录…」重新授权一次。', false);
        }
      }
    } catch (error) {
      say('读取保存目录失败：' + (error && error.message), false);
    }
  })();

  pick.addEventListener('click', async () => {
    if (typeof window.showDirectoryPicker !== 'function') {
      say('这个 Chrome 版本不支持选择目录，仍用下载目录保存。', false);
      return;
    }
    try {
      const handle = await window.showDirectoryPicker({ id: 'soutui-archive', mode: 'readwrite' });
      if (!(await api.hasWritePermission(handle, true))) {
        say('没有拿到写入权限，仍用下载目录保存。', false);
        return;
      }
      const name = await api.setHandle(handle);
      render(name);
      say('已保存：' + name, true);
    } catch (error) {
      if (error && error.name === 'AbortError') return; // 用户自己取消的，不用报错
      say('选择目录失败：' + (error && error.message), false);
    }
  });

  reset.addEventListener('click', async () => {
    try {
      await api.clearHandle();
      render('');
      say('已恢复默认：保存到浏览器下载目录。', true);
    } catch (error) {
      say('恢复默认失败：' + (error && error.message), false);
    }
  });
})();
