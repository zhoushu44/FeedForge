/* 出图主体提示词设置面板（lite 版附加）
 * 作用：把 local_ai_patch.js 里 CFG.SUBJECT_GUARD 的取值搬到界面上，可随时改、立即生效。
 * 存储键：chrome.storage.local.liteImageGuard（字符串；删除即回到内置童装默认）
 * 挂载位置：扩展「设置」页右下角浮动按钮，不依赖任何外部样式与文件。
 */
(function () {
  'use strict';
  if (window.__liteGuardUI) return;
  window.__liteGuardUI = true;

  var KEY = 'liteImageGuard';
  var DEFAULT_GUARD = '画面中的人物必须是 3-12 岁儿童：头身比约 1:5~1:6，圆脸、肩膀窄、儿童体态，' +
    '严禁出现成年人、青少年或成年模特的脸和身材；如果参考图里是成人穿着这件衣服，' +
    '只参考服装的款式、颜色、图案、版型，必须重新画成儿童穿着，不要把成人的脸和身体照搬过来；' +
    '儿童站姿坐姿自然大方，不做成人化的性感或摆拍姿势';

  function el(tag, css, text) {
    var d = document.createElement(tag);
    if (css) d.style.cssText = css;
    if (text != null) d.textContent = text;
    return d;
  }

  function build() {
    if (!document.body) return;
    if (document.getElementById('liteGuardFab')) return;

    var fab = el('button', [
      'position:fixed', 'right:18px', 'bottom:18px', 'z-index:2147483000',
      'padding:10px 14px', 'border:0', 'border-radius:999px', 'cursor:pointer',
      'background:#ff4d6d', 'color:#fff', 'font-size:13px', 'font-weight:600',
      'box-shadow:0 6px 18px rgba(0,0,0,.25)', 'font-family:inherit'
    ].join(';'), '出图提示词');
    fab.id = 'liteGuardFab';
    fab.title = '修改出图用的主体提示词（童装 → 强制儿童模特）';

    var panel = el('div', [
      'position:fixed', 'right:18px', 'bottom:70px', 'z-index:2147483001',
      'width:420px', 'max-width:calc(100vw - 36px)', 'max-height:76vh', 'overflow:auto',
      'background:#fff', 'color:#1a1a1a', 'border:1px solid #e3e3e3', 'border-radius:12px',
      'box-shadow:0 18px 48px rgba(0,0,0,.28)', 'padding:14px 16px 16px',
      'font:13px/1.6 -apple-system,"Microsoft YaHei",sans-serif', 'display:none'
    ].join(';'));

    var head = el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;');
    head.appendChild(el('strong', 'font-size:14px;', '出图主体提示词'));
    var close = el('button', 'border:0;background:transparent;cursor:pointer;font-size:18px;line-height:1;color:#888;', '×');
    head.appendChild(close);
    panel.appendChild(head);

    panel.appendChild(el('div', 'color:#666;margin:6px 0 10px;font-size:12px;',
      '这段文字会拼在每次出图提示词的最前面（优先级最高）。默认是童装锁儿童；' +
      '文案模型把商品判成「女装」时，就是这里把它掰回来。'));

    var ta = el('textarea', [
      'width:100%', 'box-sizing:border-box', 'min-height:128px', 'resize:vertical',
      'padding:9px 10px', 'border:1px solid #d8d8d8', 'border-radius:8px',
      'font:12px/1.65 -apple-system,"Microsoft YaHei",monospace', 'color:#111', 'background:#fafafa'
    ].join(';'));
    ta.id = 'liteGuardText';
    ta.placeholder = '留空则使用内置童装默认';
    panel.appendChild(ta);

    var status = el('div', 'margin:8px 0 10px;font-size:12px;color:#0a7d32;min-height:18px;');
    panel.appendChild(status);

    var row = el('div', 'display:flex;gap:8px;flex-wrap:wrap;');
    function btn(label, bg, fg) {
      var b = el('button', [
        'padding:8px 12px', 'border:1px solid ' + (bg === '#fff' ? '#d8d8d8' : bg),
        'border-radius:8px', 'cursor:pointer', 'font-size:12px', 'font-weight:600',
        'background:' + bg, 'color:' + fg, 'font-family:inherit'
      ].join(';'), label);
      return b;
    }
    var save = btn('保存并生效', '#ff4d6d', '#fff');
    var reset = btn('恢复童装默认', '#fff', '#333');
    var clear = btn('关闭', '#fff', '#666');
    row.appendChild(save);
    row.appendChild(reset);
    row.appendChild(clear);
    panel.appendChild(row);

    panel.appendChild(el('div', 'margin-top:10px;font-size:11px;color:#999;',
      '对应代码：local_ai_patch.js 里 CFG.SUBJECT_GUARD / buildImagePrompt()。' +
      '改完不用重载扩展，下一次出图就按新提示词走（面板日志会打印「主体提示词：…」）。'));

    function setStatus(t, ok) {
      status.textContent = t || '';
      status.style.color = ok === false ? '#c62828' : '#0a7d32';
    }

    function load() {
      try {
        chrome.storage.local.get(KEY, function (got) {
          var v = got && got[KEY];
          var custom = typeof v === 'string' && v.trim();
          ta.value = custom ? v : DEFAULT_GUARD;
          setStatus(custom ? '当前：自定义（已保存）' : '当前：内置童装默认（未自定义）');
        });
      } catch (e) {
        ta.value = DEFAULT_GUARD;
        setStatus('读取存储失败：' + e.message, false);
      }
    }

    save.onclick = function () {
      var v = String(ta.value || '').trim();
      if (!v) { setStatus('内容为空，请写点文字，或点「恢复童装默认」', false); return; }
      var patch = {};
      patch[KEY] = v;
      chrome.storage.local.set(patch, function () {
        if (chrome.runtime.lastError) { setStatus('保存失败：' + chrome.runtime.lastError.message, false); return; }
        setStatus('✓ 已保存，下一次出图生效');
      });
    };

    reset.onclick = function () {
      chrome.storage.local.remove(KEY, function () {
        ta.value = DEFAULT_GUARD;
        setStatus('✓ 已恢复内置童装默认');
      });
    };

    close.onclick = function () { panel.style.display = 'none'; };
    fab.onclick = function () {
      var open = panel.style.display !== 'none';
      panel.style.display = open ? 'none' : 'block';
      if (!open) load();
    };

    document.body.appendChild(fab);
    document.body.appendChild(panel);

    // 支持 options.html#image-guard 直接打开
    if (String(location.hash || '').indexOf('image-guard') >= 0) {
      panel.style.display = 'block';
      load();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', build, { once: true });
  } else {
    build();
  }
})();
