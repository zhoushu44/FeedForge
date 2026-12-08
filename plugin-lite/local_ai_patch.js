/* ============================================================================
 * local_ai_patch.js
 * 用自有 API（New API 中转 / Google 原生）替换原平台后端。
 * 只覆盖 PlatformClient 上搜推图文用到的方法，不动插件其余逻辑。
 * 加载方式：background.js 末尾 importScripts("local_ai_patch.js")
 *
 * 支持两种协议，自动识别：
 *   1) openai  —— 中转站 OpenAI 兼容（/v1/chat/completions、/v1/images/*）
 *   2) google  —— Google 原生（/v1beta/models/xxx:generateContent）
 * 生图按「chat 出图 → images/edits → images/generations」顺序尝试，
 * 模型名也按候选列表依次回退，命中即用。
 * ==========================================================================*/
(function () {
  'use strict';

  /* ======================= 配置区：只改这里 ======================= */
  const CFG = {    // 你的 API 站点地址（中转站一般到域名即可，会自动补 /v1）
    // 例：https://api.xxx.com  或  https://api.xxx.com/v1
    // ★ 不要把地址和密钥写死在这里：插件文件会随安装包发给使用者，写进来等于公开。
    //   改为在扩展存储里配置，只存在你自己的机器上：
    //   chrome.storage.local.set({ liteAiConfig: { BASE: 'https://api.xxx.com', KEY: 'sk-…' } })
    BASE: '',
    // 令牌（同上，从扩展存储读取，源码里不出现）
    KEY: '',
    // 协议：auto | openai | google
    // 该站点没有 Google 图像模型（gemini-4 系列是纯文本），所以固定走 openai 兼容
    MODE: 'openai',
    // 文案模型，按顺序尝试，第一个能用的生效
    // gemini-3.8-flash 实测可稳定返回合法 JSON
    TEXT_MODELS: ['gemini-3.8-flash', 'deepseek-v4.1-flash', 'glm-5.4'],
    // 生图模型，按顺序尝试。gpt-image-2.x 实测支持图生图且能保住商品外观
    // 1k 分辨率够素材中心用，也更便宜；需要更清晰再改 2k
    IMAGE_MODELS: [
      'gpt-image-2.5-1k',
      'gpt-image-2-1k',
      'gpt-image-2.5-2k',
      'gpt-image-2-2k'
    ],
    // 出图尺寸兜底（比例异常时才会用到；正常按 imageRatio 精确计算）
    // 必须是 3:4=1536x2048 或 1:1，用 1024x1536(2:3) 会被插件整批丢弃
    IMAGE_SIZE: '1536x2048',
    // 默认比例，会被插件传入的 imageRatio 覆盖
    ASPECT_RATIO: '3:4',
    // 是否把商品主图当参考图（图生图）。关掉就是纯文生图，商品外观会变
    USE_REFERENCE_IMAGE: true,
    // 每次生成几张（普通单图任务，固定 1）
    IMAGES_PER_TASK: 1,
    // 九宫格一组几张。素材中心一个坑位组是 9 格，原平台一次任务出 9 张
    // 想省钱可以改小（比如 3），但插件会认为这一批没齐，可能一直等
    IMAGES_PER_GRID: 9,
    // 一组 9 张的并行数。实测 9~12 路并发都能过，但上游偶发 500，
    // 降到 4 路能把瞬时压力压下去，一组 9 张约 2 分钟出完
    GRID_CONCURRENCY: 4,
    // 参考图长边上限：主图原图动辄 1~3MB，9 路并发每路都要传一份，
    // 压到 1024 长边后上传量降到 1/10，图生图成功率和速度都明显更好
    REF_MAX_SIDE: 1024,
    // 单次生图超时（单张）。文档说明出图是同步阻塞，正常 20~40s，这里给 3 分钟
    GEN_TIMEOUT_MS: 180000,
    // 单张图最多尝试几次（含首次）。网关偶发 429/500、上游额度抖动时靠它兜住，
    // 避免一张失败就把整组判成失败
    IMG_RETRY: 3,
    // 最多试几个生图模型。每多试一个模型就多等一轮超时，
    // 设太大时一旦网关异常会看起来像"永久卡住"，这里限死 2 个
    MAX_MODELS_TRY: 2,
    // ★ 主体约束（出图提示词的第一优先级，拼在商品一致性之后、场景之前）
    // lite 版默认锁死童装：参考图/文案模型经常把 wearer 判成 women →
    // 出图直接变成年女模特（童装出成人图）。这里强制改写主体。
    // 改法有两种：
    //   A. 扩展「设置」页顶部「出图主体提示词」文本框，保存即生效（推荐）
    //   B. Service Worker 控制台：chrome.storage.local.set({liteImageGuard:'你的提示词'})
    // 想恢复童装默认：chrome.storage.local.remove('liteImageGuard')
    SUBJECT_GUARD: '画面中的人物必须是 3-12 岁儿童：头身比约 1:5~1:6，圆脸、肩膀窄、儿童体态，' +
      '严禁出现成年人、青少年或成年模特的脸和身材；如果参考图里是成人穿着这件衣服，' +
      '只参考服装的款式、颜色、图案、版型，必须重新画成儿童穿着，不要把成人的脸和身体照搬过来；' +
      '儿童站姿坐姿自然大方，不做成人化的性感或摆拍姿势',
    // 一个任务整体的等待上限（一组 9 张要几分钟，轮询别太早放弃）
    TASK_TIMEOUT_MS: 900000,
    // 超过这么久没有任何进展，就判定后台被休眠、直接报失败（避免界面无限转圈）
    STALL_MS: 300000
  };
  /* ============================================================== */

  // 站点地址和密钥从扩展存储读取，源码里不保存任何凭据。
  // 未配置时下面的 assertConfig() 会明确报错，不会静默走别的通道。
  const CFG_STORE_KEY = 'liteAiConfig';
  try {
    chrome.storage.local.get(CFG_STORE_KEY).then((got) => {
      const saved = got && got[CFG_STORE_KEY];
      if (!saved || typeof saved !== 'object') return;
      if (typeof saved.BASE === 'string' && saved.BASE.trim()) CFG.BASE = saved.BASE.trim();
      if (typeof saved.KEY === 'string' && saved.KEY.trim()) CFG.KEY = saved.KEY.trim();
    }).catch(() => {});
  } catch {}

  // 主体约束：storage.liteImageGuard 有值就优先用它（设置页/控制台可改，立即生效）
  const GUARD_KEY = 'liteImageGuard';
  let GUARD_TEXT = String(CFG.SUBJECT_GUARD || '').trim();
  try {
    chrome.storage.local.get(GUARD_KEY, (got) => {
      const v = got && got[GUARD_KEY];
      if (typeof v === 'string' && v.trim()) GUARD_TEXT = v.trim();
    });
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch || !(GUARD_KEY in ch)) return;
      const v = ch[GUARD_KEY].newValue;
      GUARD_TEXT = (typeof v === 'string' && v.trim()) ? v.trim() : String(CFG.SUBJECT_GUARD || '').trim();
      try { console.log('[主体提示词] 已切换为：' + GUARD_TEXT.slice(0, 40)); } catch {}
      try { panelLog('[主体提示词] 已更新，下次出图生效：' + GUARD_TEXT.slice(0, 30) + '…'); } catch {}
    });
  } catch {}

  const PC = globalThis.PlatformClient;
  if (!PC) {
    console.warn('[local-ai] PlatformClient 未就绪，跳过替换');
    return;
  }

  // 同步一份到插件日志面板：Service Worker 控制台不常开，面板里也要能看见生图进度
  const panelLog = (text) => {
    // 落盘到插件自己的运行日志（关掉控制台后仍可回查）
    try { if (typeof globalThis.persistRunLogLine === 'function') globalThis.persistRunLogLine(text); } catch {}
    try {
      chrome.runtime.sendMessage({ type: 'LOG', msg: text }, () => { void chrome.runtime.lastError; });
    } catch {}
  };
  const flat = (a) => a.map((x) => {
    if (typeof x === 'string') return x;
    try { return JSON.stringify(x); } catch { return String(x); }
  }).join(' ');
  const log = (...a) => {
    try { console.log('[local-ai]', ...a); } catch {}
    panelLog('[local-ai] ' + flat(a));
  };
  const warn = (...a) => {
    try { console.warn('[local-ai]', ...a); } catch {}
    panelLog('[local-ai] ⚠ ' + flat(a));
  };
  const TASK_PREFIX = 'localAiTask.';
  const BEAT_PREFIX = 'localAiBeat.';
  const TASK_TTL_MS = 3600 * 1000;
  // 本轮已确认不可用的生图模型（渠道缺失/无权限），避免每张图重复尝试
  const deadModels = new Set();

  /* ---------------------------- 基础工具 ---------------------------- */
  function uuid() {
    try { return crypto.randomUUID(); } catch {}
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  const isPlaceholder = (s) => !s || String(s).indexOf('YOUR-API-HOST') >= 0;

  function assertConfig() {
    if (isPlaceholder(CFG.BASE)) {
      throw new Error('尚未配置 API 地址：在扩展存储里设置 liteAiConfig.BASE（见文件顶部说明），不要写回源码');
    }
    if (!CFG.KEY) {
      throw new Error('尚未配置 API Key：在扩展存储里设置 liteAiConfig.KEY（见文件顶部说明），不要写回源码');
    }
  }

  function mode() {
    if (CFG.MODE === 'google' || CFG.MODE === 'openai') return CFG.MODE;
    return /generativelanguage\.googleapis\.com/i.test(CFG.BASE) ? 'google' : 'openai';
  }

  // 归一化成「到 /v1 为止」的根地址
  function rootBase() {
    let b = String(CFG.BASE || '').trim().replace(/\/+$/, '');
    if (mode() === 'google') {
      if (!/\/v1beta$/.test(b)) b = b.replace(/\/(v1|v1beta).*$/, '') + '/v1beta';
      return b;
    }
    if (/\/v1$/.test(b)) return b;
    b = b.replace(/\/v1\/.*$/, '');
    return b + '/v1';
  }

  async function blobToDataURL(blob) {
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    const mime = (blob && blob.type) || 'image/jpeg';
    return 'data:' + mime + ';base64,' + btoa(binary);
  }

  function dataURLToBlob(dataURL) {
    const m = /^data:([^;,]+)?(;base64)?,/.exec(dataURL);
    if (!m) throw new Error('不是合法的 dataURL');
    const mime = m[1] || 'image/jpeg';
    const body = dataURL.slice(m[0].length);
    const bin = m[2] ? atob(body) : decodeURIComponent(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function dataURLParts(dataURL) {
    const m = /^data:([^;,]+)?;base64,(.*)$/s.exec(String(dataURL || ''));
    if (!m) return null;
    return { mime: m[1] || 'image/png', b64: m[2] };
  }

  // 按比例算精确尺寸。插件要求上传的图必须是 3:4(0.75) 或 1:1，
  // 用原始的 1024x1536 会得到 2:3(0.667)，会被插件的比例过滤整批丢掉。
  // 实测该中转站接受任意尺寸并严格按比例返回（1536x2048 → 1536x2048）。
  function sizeForRatio(ratio) {
    const r = String(ratio || CFG.ASPECT_RATIO);
    const m = /^(\d+):(\d+)$/.exec(r);
    if (!m) return CFG.IMAGE_SIZE;
    const w = Number(m[1]), h = Number(m[2]);
    if (!w || !h) return CFG.IMAGE_SIZE;
    const v = w / h;
    if (Math.abs(v - 1) < 0.04) return '1536x1536';
    // 长边固定 2048，短边按比例算，取 8 的倍数
    const long = 2048;
    const calc = v < 1
      ? Math.round((long * v) / 8) * 8 + 'x' + long
      : long + 'x' + (Math.round((long / v) / 8) * 8);
    return calc;
  }

  // 收尾处理：① 比例偏离目标时居中裁切到精确比例（插件只认 3:4 / 1:1，否则整批丢弃）
  //          ② 统一转成真正的 JPEG（图片空间上传时按 .jpg + image/jpeg 构造 File，
  //             塞 PNG 字节会被淘宝判为无效文件）
  async function finalizeImage(dataURL, ratio) {
    const orig = { url: dataURL, cropped: false, jpeg: false };
    try {
      if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return orig;
      const parts = dataURLParts(dataURL);
      if (!parts) return orig;

      const bin = atob(parts.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([bytes], { type: parts.mime }));

      // 目标比例
      let target = 0;
      const m = /^(\d+):(\d+)$/.exec(String(ratio || ''));
      if (m && Number(m[2])) target = Number(m[1]) / Number(m[2]);

      const cur = bmp.width / bmp.height;
      let sw = bmp.width, sh = bmp.height, sx = 0, sy = 0, cropped = false;
      if (target && Math.abs(cur - target) > 0.02) {
        if (cur > target) {
          sw = Math.round(bmp.height * target);
          sx = Math.round((bmp.width - sw) / 2);
        } else {
          sh = Math.round(bmp.width / target);
          sy = Math.round((bmp.height - sh) / 2);
        }
        cropped = true;
      }

      const canvas = new OffscreenCanvas(sw, sh);
      canvas.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
      if (bmp.close) bmp.close();

      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
      const url = await blobToDataURL(blob);
      if (!url || url.indexOf('data:image/jpeg') !== 0) return orig;
      if (cropped) warn('比例校正 ' + (Math.round(cur * 1000) / 1000) + ' → ' + (Math.round((sw / sh) * 1000) / 1000) + '（' + sw + 'x' + sh + '）');
      return { url: url, cropped: cropped, jpeg: true };
    } catch (e) {
      warn('图片收尾处理跳过：' + (e && e.message));
      return orig;
    }
  }

  // 参考图压缩：长边超过 maxSide 就等比缩小并转 JPEG。
  // 主图原图常有 1~3MB，9 路并发的图生图每路都要传一份，是本环节最大的隐形瓶颈
  async function downscaleDataURL(dataURL, maxSide, quality) {
    try {
      if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return dataURL;
      const parts = dataURLParts(dataURL);
      if (!parts) return dataURL;
      const bin = atob(parts.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([bytes], { type: parts.mime }));
      const bw = bmp.width, bh = bmp.height;
      const max = Math.max(256, Number(maxSide) || 1024);
      const longSide = Math.max(bw, bh);
      if (longSide <= max) { if (bmp.close) bmp.close(); return dataURL; }
      const k = max / longSide;
      const w = Math.max(1, Math.round(bw * k));
      const h = Math.max(1, Math.round(bh * k));
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
      if (bmp.close) bmp.close();
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality || 0.9 });
      const url = await blobToDataURL(blob);
      if (!url) return dataURL;
      log('参考图压缩 ' + bw + 'x' + bh + ' → ' + w + 'x' + h +
          '（' + Math.round(dataURL.length / 1024) + 'KB → ' + Math.round(url.length / 1024) + 'KB）');
      return url;
    } catch (e) {
      warn('参考图压缩跳过：' + (e && e.message));
      return dataURL;
    }
  }

  async function postJSON(url, body, headers, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 120000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (!res.ok) {
        const msg = (json && json.error && (json.error.message || json.error)) || text.slice(0, 300);
        const err = new Error('HTTP ' + res.status + '：' + msg);
        err.status = res.status;
        err.body = json || text;
        throw err;
      }
      if (json === null) throw new Error('返回的不是 JSON：' + text.slice(0, 200));
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  async function getJSON(url, headers, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 20000);
    try {
      const res = await fetch(url, { method: 'GET', headers: headers || {}, signal: ctrl.signal });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (!res.ok) {
        const msg = (json && json.error && (json.error.message || json.error)) || text.slice(0, 300);
        const err = new Error('HTTP ' + res.status + '：' + msg);
        err.status = res.status;
        throw err;
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  function authHeaders() {
    return { Authorization: 'Bearer ' + CFG.KEY };
  }

  /* ---------------------------- 图片结果提取 ---------------------------- */
  // 这些网关的图片直链一直在换形态，且经常不带扩展名：
  //   https://v4-gateway-v1.shyfai.cn/v1/images/assets/7e31f283-8703-...（2026-11 的格式）
  //   https://r2.fycsai.com/images/34d692e0-df63-4f04-8c7d-70b57fa42b41/0（2026-12 的格式）
  // 旧逻辑只认 .png/.jpg 结尾 → HTTP 200 却"解析不到图片"，整组判失败。
  // 现在按"路径语义 + 常见图床域名"认，最后还有一层任意 URL 兜底（见 extractImages）。
  function isImageURL(s) {
    const v = String(s || '').trim();
    if (!/^https?:\/\//i.test(v)) return false;
    if (/\s/.test(v)) return false;
    if (/\.(png|jpe?g|webp|gif|avif|bmp|heic)(\?|#|$)/i.test(v)) return true;
    if (/\/(images?|assets?|files?|img|imgs|media|outputs?|attachments?|blobs?|photos?)\//i.test(v)) return true;
    // 常见图床 / 对象存储（r2 = Cloudflare R2、cos/oss/s3 等）
    if (/^https?:\/\/([a-z0-9-]+\.)*(r2|cos|oss|s3|cdn|img|image|images|pic|static|blob|cloudfront|aliyuncs|myqcloud|fycsai|shyfai)[a-z0-9.-]*\.(com|net|cn|io|xyz|org|top|cc)\//i.test(v)) return true;
    return false;
  }

  // 兜底：把响应里所有 http(s) 链接捞出来（图片域名再换也能接住，
  // 真伪交给下载阶段用 content-type 判断）
  function collectAnyURLs(node, out, depth) {
    if (!node || depth > 8 || out.length >= 6) return;
    if (typeof node === 'string') {
      const v = node.trim();
      if (/^https?:\/\/[^\s"']+$/i.test(v) &&
        !/\.(html?|php|aspx?|jsp|js|css|json|xml|txt)(\?|#|$)/i.test(v) &&
        out.indexOf(v) < 0) out.push(v);
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) collectAnyURLs(node[i], out, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) collectAnyURLs(node[keys[i]], out, depth + 1);
  }

  // 递归扫响应，把里面所有内联 base64 / 图片 URL 都捞出来
  function collectImages(node, out, depth) {
    if (!node || depth > 8 || out.length >= 8) return;
    if (typeof node === 'string') {
      if (/^data:image\//i.test(node)) out.push({ kind: 'dataurl', value: node });
      else if (isImageURL(node)) out.push({ kind: 'url', value: node });
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) collectImages(node[i], out, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;

    // data[].url / images[].url 是 OpenAI 图片响应的权威字段，先认它
    if (typeof node.url === 'string' && isImageURL(node.url)) {
      out.push({ kind: 'url', value: node.url });
      return;
    }
    const inline = node.inlineData || node.inline_data;
    if (inline && typeof inline.data === 'string' && inline.data.length > 200) {
      out.push({ kind: 'b64', value: inline.data, mime: inline.mimeType || inline.mime_type || 'image/png' });
      return;
    }
    if (typeof node.b64_json === 'string' && node.b64_json.length > 200) {
      out.push({ kind: 'b64', value: node.b64_json, mime: node.mime_type || 'image/png' });
      return;
    }
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) collectImages(node[keys[i]], out, depth + 1);
  }

  function extractImages(json) {
    const raw = [];
    collectImages(json, raw, 0);
    // 兜底：一个都没认出来时，把响应里的 http 链接全部当候选（下载阶段校验 content-type）
    if (!raw.length) {
      const urls = [];
      collectAnyURLs(json, urls, 0);
      if (urls.length) {
        warn('响应里没有标准图片字段，按候选链接兜底 ' + urls.length + ' 个：' + urls[0].slice(0, 90));
        urls.forEach((u) => raw.push({ kind: 'url', value: u }));
      }
    }
    // 去重，优先 dataURL / b64（省一次下载）
    const seen = new Set();
    const list = [];
    for (const it of raw) {
      const sig = it.value.slice(0, 120);
      if (seen.has(sig)) continue;
      seen.add(sig);
      list.push(it);
    }
    return list;
  }

  const pause = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

  async function imageToDataURL(item) {
    if (item.kind === 'dataurl') return item.value;
    if (item.kind === 'b64') return 'data:' + item.mime + ';base64,' + item.value;
    // 出图链接走的是第三方 CDN，偶发 5xx / 超时，下载单独重试几次再判这张失败
    let last = null;
    for (let i = 1; i <= 3; i++) {
      try {
        const res = await fetch(item.value, { cache: 'no-store' });
        if (!res.ok) throw new Error('下载生成图失败：HTTP ' + res.status);
        const ct = String(res.headers.get('content-type') || '').toLowerCase();
        // 兜底候选可能是 HTML 页面或 JSON，认一下 content-type，别把网页当图存进去
        if (ct && !/^image\//.test(ct) && !/octet-stream/.test(ct)) {
          throw new Error('链接不是图片（content-type=' + ct + '）');
        }
        return await blobToDataURL(await res.blob());
      } catch (e) {
        last = e;
        if (i < 3) {
          warn('取图第 ' + i + ' 次失败（' + ((e && e.message) || e) + '），重试…');
          await pause(1200 * i);
        }
      }
    }
    throw last || new Error('下载生成图失败');
  }

  // 一次响应里可能有多个候选（data[].url 多条 / 兜底抓到的杂链），
  // 依次试到拿到真图片为止，别因为第一个是坏链就整张失败
  async function firstImageDataURL(items) {
    const list = Array.isArray(items) ? items : [];
    let last = null;
    for (let i = 0; i < list.length && i < 4; i++) {
      try {
        return await imageToDataURL(list[i]);
      } catch (e) {
        last = e;
        warn('候选图 ' + (i + 1) + '/' + list.length + ' 不可用：' + ((e && e.message) || e));
      }
    }
    throw last || new Error('响应里没有可下载的图片');
  }

  // 模型不存在 / 无权限时，换个模型继续试
  function shouldTryNextModel(e) {
    const s = String((e && e.message) || e || '');
    const st = e && e.status;
    return st === 404 || st === 400 || st === 403 || /model|not found|not_exist|unsupported|无可用渠道|不存在|无权/i.test(s);
  }

  // 这个模型的渠道彻底不可用（不是暂时的超时/限流），本轮后续图直接跳过它
  function isModelDead(e) {
    const s = String((e && e.message) || e || '');
    const st = e && e.status;
    if (st === 404 || st === 403) return true;
    if (st === 400 && /model|not found|not_exist|unsupported|不存在|无权|channel/i.test(s)) return true;
    return /无可用渠道|模型不存在|model_not_found|not found|不支持该模型/i.test(s);
  }

  /* ---------------------------- 任务表 ---------------------------- */
  // 存任务时顺带清理过期任务。get(null) 会把所有任务（含几十 MB 图片数据）读出来，
  // 一组 9 张图每张都要存一次进度，所以只每 6 次清理一回，避免反复搬运大对象拖慢出图
  let _setTaskCount = 0;
  async function setTask(id, val) {
    const patch = {};
    patch[TASK_PREFIX + id] = val;
    await chrome.storage.local.set(patch);
    if ((++_setTaskCount % 6) !== 1) return;
    try {
      const all = await chrome.storage.local.get(null);
      const now = Date.now();
      const dead = Object.keys(all).filter(function (k) {
        if (k.indexOf(TASK_PREFIX) === 0) {
          return all[k] && all[k].createdAt && now - all[k].createdAt > TASK_TTL_MS;
        }
        if (k.indexOf(BEAT_PREFIX) === 0) {
          return typeof all[k] === 'number' && now - all[k] > TASK_TTL_MS;
        }
        return false;
      });
      if (dead.length) await chrome.storage.local.remove(dead);
    } catch {}
  }

  async function getTask(id) {
    const got = await chrome.storage.local.get(TASK_PREFIX + id);
    return got[TASK_PREFIX + id] || null;
  }

  // 单独存心跳，避免每 20s 重写一次几 MB 的图片数据
  async function beat(id) {
    try {
      const patch = {};
      patch[BEAT_PREFIX + id] = Date.now();
      await chrome.storage.local.set(patch);
    } catch {}
  }

  async function gotBeat(id) {
    try {
      const got = await chrome.storage.local.get(BEAT_PREFIX + id);
      return got[BEAT_PREFIX + id] || 0;
    } catch { return 0; }
  }

  /* ---------------------------- 提示词 ---------------------------- */
  function buildCopyPrompt(ctx) {
    const hints = [];
    if (ctx.productHint) hints.push('商品信息（只作事实来源，不要整句照抄）：' + ctx.productHint);
    if (ctx.product) {
      if (ctx.product.features) hints.push('商品特征：' + ctx.product.features);
      if (ctx.product.is_intimate) hints.push('属于贴身衣物，文案避免过度暴露的描写');
    }
    if (ctx.buyerShow) hints.push('用途：买家秀风格，第一人称口吻');
    if (ctx.rowScenes) hints.push('用途：需要多个可选的场景描述');
    return [
      '你是淘宝「搜推图文」种草文案写手，服务童装类目商家。',
      '同一个商品要并排发 3 条种草内容，三条的标题、正文必须来自不同角度，句式也不能相同。',
      '只输出 JSON，结构为：',
      '{"variants":[{"title":"标题1","body":"正文1","topics":"#话题1 #话题2 #话题3"},{"title":"标题2","body":"正文2","topics":"..."},{"title":"标题3","body":"正文3","topics":"..."}],"scenes":["场景1","场景2","场景3"],"product":{"features":"一句话商品特征","wearer":"none","is_intimate":false}}',
      '写标题 title：',
      '1. 每条 10-18 个汉字，无标点、无 emoji、不带价格或促销词，不堆砌关键词；',
      '2. 结构走「人群或风格 + 品类 + 1 个具体卖点」，像人话，例如：儿童宽松休闲裤侧袋松紧腰、男童加绒卫裤束脚保暖；',
      '3. 三条标题各用一个不同卖点：A 版型/剪裁，B 面料/保暖舒适，C 场景/穿搭。',
      '写正文 body：',
      '4. 每条 60-120 个汉字，2-3 句；先写 1 句版型或做工细节（侧袋、拼接线、松紧腰头、螺纹袖口、包边等），再写 1 句面料手感或保暖/透气，最后 1 句穿去什么场合、怎么选码；',
      '5. 口语化、具体、可信，可以用「不挑腿型」「活动不勒」「洗了不跑绒」这类体验描述；不写价格、不写「爆款」「必买」「闭眼入」，不带 emoji，正文里不要出现 # 话题。',
      '写话题 topics：',
      '6. 3-5 个，每个以 # 开头、空格分隔，紧扣品类与场景，例如：#儿童休闲裤 #宽松版型 #幼儿园穿搭。',
      '其它：',
      '7. 三条之间标题卖点不重复，正文开头第一句的句式不重复，同一个词不要连着出现两次；',
      '8. 商品信息里的数字（90白鸭绒、60支、A类、100%棉）照原样用阿拉伯数字和字母，不要写成「九十」「六十」；',
      '9. 商品信息里的颜色、材质、版型可以作为事实使用，但不要照抄整条商品标题；',
      '10. scenes 输出 3 条，每条 8-20 个汉字，描述拍摄场景；wearer 只能是 men / women / none 之一（童装一般用 none），is_intimate 用 true/false；',
      '11. 只输出 JSON，不要任何解释文字、不要 markdown 代码块。',
      hints.length ? '补充信息：\n' + hints.join('\n') : ''
    ].filter(Boolean).join('\n');
  }

  // 原版 /api/search-material/copy 的 variants 是对象数组 [{title, body, topics}]，
  // 搜推 S8c 直接读 y.title / y.body / y.topics。之前返回纯字符串，导致拿不到字段 →
  // 三个槽位全部回退成「商品标题兜底」，看起来就是三条一模一样的标题+关键词堆砌。
  function normalizeCopyItem(x) {
    if (x && typeof x === 'object') {
      const title = String(x.title || x.headline || '').trim();
      let body = String(x.body || x.content || x.text || x.desc || '').trim();
      let topics = x.topics || x.tags || '';
      if (Array.isArray(topics)) {
        topics = topics.map((t) => String(t || '').trim()).filter(Boolean)
          .map((t) => (t.charAt(0) === '#' ? t : '#' + t)).join(' ');
      } else {
        topics = String(topics || '').trim();
      }
      if (!title.trim() && !body.trim()) return null;
      return { title: title.slice(0, 30), body: body.slice(0, 1000), topics: topics.slice(0, 200) };
    }
    // 兜底：模型仍返回纯字符串时，按第一句切标题、其余当正文
    const s = String(x || '').trim();
    if (!s) return null;
    const first = (s.split(/[。！!？?\n]/)[0] || s).trim();
    const title = first.slice(0, 18);
    const body = (s.length > title.length ? s.slice(title.length) : s).replace(/^[，,。；;、\s]+/, '');
    return { title, body: body.slice(0, 1000), topics: '' };
  }

  // 一组 9 张时的构图差异，避免九宫格里 9 张长得一样
  const DIVERSITY = ['正面全身', '侧身四十五度', '背面全身', '半身近景', '面料与印花细节特写',
    '平铺俯拍', '坐姿抓拍', '行走中抓拍', '低角度仰拍'];

  function buildImagePrompt(ctx, idx) {
    const i = Math.max(0, Number(idx) || 0);
    const total = Math.max(1, Number(ctx.total) || 1);
    const parts = [];
    parts.push('以参考图中的商品为主体，生成一张电商展示图。');
    parts.push('必须严格保持商品的款式、颜色、图案、版型、logo 与参考图一致，不要改变商品本身的外观。');
    // 主体约束排在最前面：文案模型给的 wearer 经常是 women（童装被判成女装），
    // 单纯加一句"模特为女性"就会直出成人图。这里用主体约束把它盖掉。
    const guard = String(GUARD_TEXT || '').trim();
    const isKid = /儿童|童装|小孩|宝宝|婴|幼儿|学生/.test(guard);
    if (guard) parts.push('人物与主体（最高优先级，必须遵守）：' + guard);
    // 插件可以给每张单独配提示词（素材中心的"每张提示词"），优先用它
    const per = (ctx.perImagePrompts || [])[i];
    if (per) parts.push(String(per).trim());
    if (ctx.extraPrompt) parts.push(String(ctx.extraPrompt).trim());
    if (ctx.product) {
      if (ctx.product.features) parts.push('商品特征：' + ctx.product.features);
      if (isKid) {
        // 童装模式：wearer 一律按儿童处理，only 显式"不放人物"时才拍静物
        if (ctx.product.wearer === 'none') parts.push('画面以儿童模特穿着该商品为主；确实不适合上身的单品可平铺或挂拍展示，但仍不得出现成人的手或身体');
      } else {
        if (ctx.product.wearer === 'women') parts.push('模特为女性');
        if (ctx.product.wearer === 'men') parts.push('模特为男性');
        if (ctx.product.wearer === 'none') parts.push('画面不放人物，只拍商品');
      }
    }
    // 场景：优先按行场景轮换，没有再用统一自定义场景
    const scenes = ctx.rowScenes || [];
    const scene = scenes.length ? scenes[i % scenes.length] : '';
    if (scene) parts.push('场景：' + scene);
    else if (ctx.customScene) parts.push('场景：' + String(ctx.customScene).trim());
    if (total > 1) parts.push('构图：' + DIVERSITY[i % DIVERSITY.length] + '，与同组其他张在视角和景别上要有明显区别');
    if (ctx.aspectRatio) parts.push('画面比例 ' + ctx.aspectRatio);
    parts.push('画面干净、光线自然、分辨率清晰，适合电商素材中心展示，不要出现文字和水印');
    // 结尾再压一遍：图像模型对靠后的短句权重不低，长提示词里前一句约束容易被稀释
    if (isKid) parts.push('再次确认：画面里的人是儿童，不是成年人');
    return parts.filter(Boolean).map((s) => String(s).replace(/[。.，,；;]+$/, '')).join('。') + '。';
  }

  /* ---------------------------- 生图：三种打法 ---------------------------- */

  // 打法 A：chat/completions 出图（Gemini 图像模型走中转站的标准形态）
  async function tryChatImage(model, prompt, refDataURL, aspectRatio) {
    const content = [];
    if (refDataURL && CFG.USE_REFERENCE_IMAGE) {
      content.push({ type: 'image_url', image_url: { url: refDataURL } });
    }
    content.push({ type: 'text', text: prompt });
    const body = {
      model: model,
      messages: [{ role: 'user', content: content.length === 1 ? content[0].text : content }],
      modalities: ['image', 'text'],
      stream: false
    };
    // Gemini 走中转时，比例通常靠提示词 + 这个字段双保险
    body.image_config = { aspect_ratio: aspectRatio };
    if (aspectRatio) body.extra_body = { image_config: { aspect_ratio: aspectRatio } };
    return postJSON(rootBase() + '/chat/completions', body, authHeaders(), CFG.GEN_TIMEOUT_MS);
  }

  // 打法 B：Google 原生 generateContent
  async function tryGoogleNative(model, prompt, refDataURL, aspectRatio) {
    const parts = [];
    const ref = dataURLParts(refDataURL);
    if (ref && CFG.USE_REFERENCE_IMAGE) {
      parts.push({ inline_data: { mime_type: ref.mime, data: ref.b64 } });
    }
    parts.push({ text: prompt });
    const body = {
      contents: [{ role: 'user', parts: parts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        imageConfig: { aspectRatio: aspectRatio || CFG.ASPECT_RATIO }
      }
    };
    const url = rootBase() + '/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(CFG.KEY);
    return postJSON(url, body, {}, CFG.GEN_TIMEOUT_MS);
  }

  // 打法 C1：images/edits（OpenAI 风格图生图）
  // 该站点按模型名分档计价，文档要求 model 与 size 档位匹配（1k→1024 级、2k→2048 级）。
  // 我们默认用 1k 档配 1536x2048（便宜且出图够大，实测通过），一旦上游严格校验尺寸被拒，
  // 自动退回该档位的标准尺寸，避免整组 9 张全挂。
  async function imageEditsOnce(model, prompt, refDataURL, size) {
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', prompt);
    form.append('n', String(CFG.IMAGES_PER_TASK));
    form.append('size', size);
    form.append('quality', 'auto');
    form.append('image', dataURLToBlob(refDataURL), 'main.png');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CFG.GEN_TIMEOUT_MS);
    try {
      const res = await fetch(rootBase() + '/images/edits', {
        method: 'POST', headers: authHeaders(), body: form, signal: ctrl.signal
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (!res.ok) {
        const msg = (json && json.error && (json.error.message || json.error)) || text.slice(0, 300);
        const err = new Error('HTTP ' + res.status + '：' + msg);
        err.status = res.status;
        throw err;
      }
      if (!json) throw new Error('返回的不是 JSON');
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  // 模型名 → 档位（站点按 -1k/-2k/-4k 分档计价，尺寸要跟上）
  function tierOf(model) {
    const s = String(model || '');
    if (/-4k$/.test(s)) return 4;
    if (/-2k$/.test(s)) return 2;
    if (/-1k$/.test(s)) return 1;
    return 0;
  }

  // 该档位的标准尺寸（按站点文档 09 节的像素表换算）
  function tierSize(model, ratio) {
    const t = tierOf(model);
    if (!t) return '';
    const m = /^(\d+):(\d+)$/.exec(String(ratio || CFG.ASPECT_RATIO));
    const w = m ? Number(m[1]) : 3;
    const h = m ? Number(m[2]) : 4;
    if (!w || !h) return '';
    if (w === h) return t === 1 ? '1024x1024' : (t === 2 ? '2048x2048' : '4096x4096');
    const long = t === 1 ? 1152 : (t === 2 ? 2048 : 3840);
    const short = Math.round((long * Math.min(w, h)) / Math.max(w, h) / 64) * 64;
    return w > h ? (long + 'x' + short) : (short + 'x' + long);
  }

  // 先按"长边 2048"（画质好），被尺寸校验拒绝再退回档位标准尺寸
  function sizeList(model, ratio) {
    const a = sizeForRatio(ratio);
    const b = tierSize(model, ratio);
    return b && b !== a ? [a, b] : [a];
  }

  async function tryImageEdits(model, prompt, refDataURL, ratio) {
    const sizes = sizeList(model, ratio);
    let lastErr = null;
    for (let i = 0; i < sizes.length; i++) {
      try {
        return await imageEditsOnce(model, prompt, refDataURL, sizes[i]);
      } catch (e) {
        lastErr = e;
        const st = e && e.status;
        const sizeIssue = (st === 400 || st === 422) &&
          /size|dimension|resolution|分辨率|尺寸|pixel/i.test(String((e && e.message) || ''));
        if (!sizeIssue || i === sizes.length - 1) throw e;
        warn('尺寸 ' + sizes[i] + ' 被上游拒绝，改用档位标准尺寸 ' + sizes[i + 1] + ' 重试');
      }
    }
    throw lastErr || new Error('图生图失败');
  }

  // 打法 C2：images/generations（纯文生图兜底）
  async function tryImageGen(model, prompt, ratio) {
    const sizes = sizeList(model, ratio);
    let lastErr = null;
    for (let i = 0; i < sizes.length; i++) {
      try {
        return await postJSON(rootBase() + '/images/generations', {
          model: model,
          prompt: prompt,
          n: CFG.IMAGES_PER_TASK,
          size: sizes[i]
        }, authHeaders(), CFG.GEN_TIMEOUT_MS);
      } catch (e) {
        lastErr = e;
        const st = e && e.status;
        const sizeIssue = (st === 400 || st === 422) &&
          /size|dimension|resolution|分辨率|尺寸|pixel/i.test(String((e && e.message) || ''));
        if (!sizeIssue || i === sizes.length - 1) throw e;
      }
    }
    throw lastErr || new Error('文生图失败');
  }

  // 开启独立生图配置时只使用指定服务和模型，不回退到内置账号。
  async function customImageConfig() {
    const s = await chrome.storage.local.get(['openaiImageEnabled', 'openaiImageBaseUrl', 'openaiImageApiKey', 'openaiImageModel']);
    if (!s.openaiImageEnabled) return null;
    let base = String(s.openaiImageBaseUrl || '').trim().replace(/\/+$/, '');
    const key = String(s.openaiImageApiKey || '').trim();
    const model = String(s.openaiImageModel || '').trim();
    let url;
    try { url = new URL(base); } catch { throw new Error('生图 API 地址无效'); }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('生图 API 地址无效');
    if (!key || !model) throw new Error('请配置生图 API Key 和模型');
    base = base.replace(/\/images\/(generations|edits)$/i, '').replace(/\/+$/, '');
    if (!/\/v1$/i.test(base)) base += '/v1';
    return { base, key, model };
  }

  async function generateCustomImage(config, prompt, ref, ratio) {
    const headers = { Authorization: 'Bearer ' + config.key };
    const dimensions = /^(\d+):(\d+)$/.exec(String(ratio || CFG.ASPECT_RATIO));
    const width = dimensions ? Number(dimensions[1]) : 3;
    const height = dimensions ? Number(dimensions[2]) : 4;
    const size = width === height ? '1024x1024' : width > height ? '1536x1024' : '1024x1536';
    let json;
    if (ref) {
      if (!/^data:image\/[\w.+-]+(?:;[^,]*)?,/i.test(ref)) throw new Error('参考图格式不支持，请重新上传图片');
      const form = new FormData();
      const blob = dataURLToBlob(ref);
      form.append('model', config.model);
      form.append('prompt', prompt);
      form.append('n', String(CFG.IMAGES_PER_TASK));
      form.append('size', size);
      form.append('image', blob, 'reference.' + (blob.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, ''));
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), CFG.GEN_TIMEOUT_MS);
      try {
        const res = await fetch(config.base + '/images/edits', { method: 'POST', headers, body: form, signal: ctrl.signal });
        const text = await res.text();
        try { json = JSON.parse(text); } catch {}
        if (!res.ok) throw new Error('图生图请求失败 HTTP ' + res.status + '：' + ((json && json.error && (json.error.message || json.error)) || text.slice(0, 300)));
        if (!json) throw new Error('图生图返回的不是 JSON');
      } finally { clearTimeout(timer); }
    } else {
      json = await postJSON(config.base + '/images/generations', {
        model: config.model, prompt, n: CFG.IMAGES_PER_TASK, size
      }, headers, CFG.GEN_TIMEOUT_MS);
    }
    const imgs = extractImages(json);
    if (!imgs.length) throw new Error('生图接口未返回图片' + (ref ? '；不会丢弃参考图改用文生图' : ''));
    return { imgs, model: config.model, via: ref ? 'edits' : 'generations' };
  }

  // 统一入口：按候选模型 × 候选打法依次尝试
  async function generateImages(prompt, refDataURL, aspectRatio, tag, imageConfig) {
    if (imageConfig) return generateCustomImage(imageConfig, prompt, refDataURL, aspectRatio);
    assertConfig();
    const who = tag || '';
    const allModels = CFG.IMAGE_MODELS.filter(Boolean);
    // 已确认不可用的模型本轮直接跳过，避免每张图都重跑一遍必败的链路
    const alive = allModels.filter((m) => !deadModels.has(m));
    let models = alive.length ? alive : allModels;
    // 限制尝试模型数：每多一个模型就多等一整轮超时，网关异常时会像"永久卡住"
    const cap = Math.max(1, Number(CFG.MAX_MODELS_TRY) || 2);
    if (models.length > cap) models = models.slice(0, cap);
    const errors = [];
    const ratio = aspectRatio || CFG.ASPECT_RATIO;
    const refKB = refDataURL ? Math.round(String(refDataURL).length / 1024) : 0;

    for (const model of models) {
      // google 原生模式只走 generateContent
      if (mode() === 'google') {
        try {
          log(who + ' → ' + model + ' / google:generateContent size=' + sizeForRatio(ratio) + ' ref=' + refKB + 'KB');
          const json = await tryGoogleNative(model, prompt, refDataURL, ratio);
          const imgs = extractImages(json);
          if (imgs.length) return { imgs, model, via: 'google:generateContent' };
          errors.push(model + ' → 无图片返回');
          log(who + ' ✘ ' + model + ' 返回里没有图片');
        } catch (e) {
          errors.push(model + ' → ' + e.message);
          log(who + ' ✘ ' + model + ' 失败：' + e.message);
          if (!shouldTryNextModel(e)) continue;
        }
        continue;
      }

      // openai 兼容模式：有主图必须走图生图（edits），绝不退到纯文生图——
      // 文生图会把商品款式/图案改掉，出来的图不能用于素材中心
      const hasRef = !!(refDataURL && CFG.USE_REFERENCE_IMAGE);
      const order = hasRef ? ['edits', 'chat'] : ['generations', 'chat'];
      for (const how of order) {
        if (how === 'edits' && !hasRef) continue;
        const t0 = Date.now();
        log(who + ' → ' + model + ' / ' + how + ' size=' + sizeForRatio(ratio) +
            ' ref=' + (hasRef ? refKB + 'KB' : '无'));
        try {
          let json;
          if (how === 'edits') json = await tryImageEdits(model, prompt, refDataURL, ratio);
          else if (how === 'chat') json = await tryChatImage(model, prompt, refDataURL, ratio);
          else json = await tryImageGen(model, prompt, ratio);
          const secs = ((Date.now() - t0) / 1000).toFixed(1);
          const imgs = extractImages(json);
          if (imgs.length) {
            log(who + ' ← ' + model + '/' + how + ' 返回 ' + imgs.length + ' 张，' + secs + 's');
            return { imgs: imgs, model: model, via: how };
          }
          errors.push(model + ' → ' + how + ' 无图片返回');
          // 把响应结构摘要打出来：下次网关再换字段名，一眼能看出该改哪里
          let dig = '';
          try {
            const keys = json && typeof json === 'object' ? Object.keys(json).slice(0, 6).join(',') : typeof json;
            const first = json && Array.isArray(json.data) && json.data[0] ? JSON.stringify(json.data[0]).slice(0, 160) : '';
            dig = ' [keys=' + keys + (first ? ' | data[0]=' + first : '') + ']';
          } catch {}
          log(who + ' ✘ ' + model + '/' + how + ' 有响应但解析不到图片，' + secs + 's' + dig);
        } catch (e) {
          const secs = ((Date.now() - t0) / 1000).toFixed(1);
          errors.push(model + ' → ' + how + ' ' + e.message);
          log(who + ' ✘ ' + model + '/' + how + ' ' + e.message + '（' + secs + 's）');
          // 模型不存在 / 无渠道，记下来，这一轮后面的图别再白跑
          if (isModelDead(e)) { deadModels.add(model); break; }
        }
      }
    }
    throw new Error('所有生图模型都失败了：\n' + errors.join('\n'));
  }

  /* ---------------------------- 文案 ---------------------------- */
  // 对话配置仅影响文案/润色/拆场景，生图仍使用原 CFG。
  async function textConfig() {
    const keys = ['openaiChatEnabled', 'openaiChatBaseUrl', 'openaiChatApiKey', 'openaiChatModel'];
    const saved = await chrome.storage.local.get(keys);
    if (!saved.openaiChatEnabled) return null;
    let base = String(saved.openaiChatBaseUrl || '').trim().replace(/\/+$/, '');
    const key = String(saved.openaiChatApiKey || '').trim();
    const model = String(saved.openaiChatModel || '').trim();
    let url;
    try { url = new URL(base); } catch { throw new Error('对话 API 地址无效'); }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('对话 API 地址无效');
    if (!key || !model) throw new Error('请配置对话 API Key 和模型');
    base = base.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
    if (!/\/v1$/i.test(base)) base += '/v1';
    return { base, key, model };
  }

  async function chatText(model, prompt, sysPrompt, config) {
    const sys = sysPrompt === undefined ? '你只输出合法 JSON，不输出任何其他内容。' : sysPrompt;
    if (!config && mode() === 'google') {
      const url = rootBase() + '/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(CFG.KEY);
      const json = await postJSON(url, {
        contents: [{ role: 'user', parts: [{ text: (sys ? sys + '\n\n' : '') + prompt }] }],
        generationConfig: sys ? { responseMimeType: 'application/json', temperature: 0.8 } : { temperature: 0.8 }
      }, {}, 60000);
      const parts = (json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts) || [];
      const text = parts.map((p) => p.text || '').join('');
      if (!text) throw new Error('模型没有返回文本');
      return text;
    }
    const messages = (sys ? [{ role: 'system', content: sys }] : []).concat([{ role: 'user', content: prompt }]);
    let json;
    const textBase = config ? config.base : rootBase();
    const textHeaders = config ? { 'Authorization': 'Bearer ' + config.key } : authHeaders();
    if (sys) {
      try {
        json = await postJSON(textBase + '/chat/completions', {
          model: model,
          messages: messages,
          temperature: 0.8,
          response_format: { type: 'json_object' }
        }, textHeaders, 60000);
      } catch (e) {
        // 部分中转不支持 response_format，退回普通请求
        json = await postJSON(textBase + '/chat/completions', {
          model: model, messages: messages, temperature: 0.8
        }, textHeaders, 60000);
      }
    } else {
      json = await postJSON(textBase + '/chat/completions', {
        model: model, messages: messages, temperature: 0.8
      }, textHeaders, 60000);
    }
    const msg = json.choices && json.choices[0] && json.choices[0].message;
    let content = msg && msg.content;
    if (Array.isArray(content)) {
      content = content.map((p) => (typeof p === 'string' ? p : p.text || '')).join('');
    }
    if (!content) throw new Error('模型没有返回文本');
    return String(content);
  }

  function parseCopyJSON(text) {
    let t = String(text).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const s = t.indexOf('{');
    const e = t.lastIndexOf('}');
    if (s >= 0 && e > s) t = t.slice(s, e + 1);
    try { return JSON.parse(t); } catch { return null; }
  }

  /* ---------------------------- 生图任务 ---------------------------- */
  // 支持一组多张（九宫格 9 张），按 GRID_CONCURRENCY 并发，边出边写进度
  async function runImageJob(taskId, ctx) {
    const startedAt = Date.now();
    const total = Math.max(1, Number(ctx.total) || 1);
    const keys = new Array(total).fill(null);
    const errs = [];
    let done = 0;
    let lastModel = '';
    let lastVia = '';
    // 每任务打一次，方便确认当前用的主体提示词（改完设置不用猜有没有生效）
    log('主体提示词：' + (String(GUARD_TEXT || '').trim() || '(空)').slice(0, 70) +
        (/儿童|童装|小孩|宝宝|婴/.test(String(GUARD_TEXT || '')) ? '（童装模式：wearer 强制按儿童）' : ''));

    const save = async (status) => setTask(taskId, {
      status: status,
      keys: keys.filter(Boolean),
      total: total,
      done: done,
      createdAt: startedAt,
      started: true,
      heartbeat: Date.now(),
      finishedAt: status === 'done' ? Date.now() : 0,
      model: lastModel,
      via: lastVia,
      prompt: String(ctx.extraPrompt || '').slice(0, 200)
    });

    // service worker 空闲 30s 会被挂起，长任务靠定时调用扩展 API 续命
    let beatTimer = null;
    const startBeat = () => {
      if (beatTimer) return;
      beat(taskId);
      beatTimer = setInterval(() => {
        try { chrome.runtime.getPlatformInfo(() => {}); } catch {}
        beat(taskId);
      }, 20000);
    };
    const stopBeat = () => {
      if (beatTimer) { clearInterval(beatTimer); beatTimer = null; }
    };

    try {
      startBeat();
      await save('running');
      const imageConfig = await customImageConfig();
      let ref = ctx.inputKey && String(ctx.inputKey).indexOf('data:') === 0 ? ctx.inputKey : '';
      if (imageConfig) {
        if (ctx.inputKey && !ref) throw new Error('主图不是可用的 data URL，无法传给生图接口');
        if (ctx.refKey) {
          if (ref && ctx.refKey !== ref) throw new Error('当前生图接口不支持同时传入主图和额外参考图，请移除额外参考图');
          ref = ctx.refKey;
        }
      }
      log('开始生图：' + total + ' 张', 'ref=' + (ref ? '有主图' : '无主图'), '并发=' + Math.min(CFG.GRID_CONCURRENCY, total),
          '比例=' + ctx.aspectRatio + ' 尺寸=' + sizeForRatio(ctx.aspectRatio));
      if (!ref) warn('这一组没有参考图，只能纯文生图，商品款式可能跑偏');

      // 等待期每 10 秒报一次进行中的张数和已等秒数，
      // 这样"卡住"和"还在跑"能一眼区分开（原来这里全程静默）
      const inflight = new Map();
      const ticker = setInterval(() => {
        if (!inflight.size) return;
        const now = Date.now();
        const parts = [];
        inflight.forEach((ts, i) => parts.push('#' + (i + 1) + ' ' + Math.round((now - ts) / 1000) + 's'));
        log('等待出图 ' + done + '/' + total + ' 已完成｜进行中：' + parts.join('，'));
      }, 10000);

      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const idx = cursor++;
          if (idx >= total) return;
          const tag = '#' + (idx + 1) + '/' + total;
          inflight.set(idx, Date.now());
          const tries = Math.max(1, Number(CFG.IMG_RETRY) || 3);
          let lastErr = null;
          for (let attempt = 1; attempt <= tries; attempt++) {
            try {
              const prompt = buildImagePrompt(ctx, idx);
              const out = await generateImages(prompt, ref, ctx.aspectRatio,
                tag + (attempt > 1 ? '·重试' + (attempt - 1) : ''), imageConfig);
              const t1 = Date.now();
              const raw = await firstImageDataURL(out.imgs);
              const fixed = await finalizeImage(raw, ctx.aspectRatio);
              keys[idx] = fixed.url;
              lastModel = out.model;
              lastVia = out.via;
              done++;
              await save('running');
              log(tag + ' ✓ 完成 via=' + out.via + ' model=' + out.model +
                  (attempt > 1 ? '（第' + attempt + '次尝试）' : '') +
                  '（取图+裁切 ' + ((Date.now() - t1) / 1000).toFixed(1) + 's，' +
                  Math.round(String(fixed.url).length / 1024) + 'KB）');
              lastErr = null;
              break;
            } catch (e) {
              lastErr = e;
              const msg = String((e && e.message) || e);
              // 只有"瞬时故障"才值得重试：5xx / 429 / 超时 / 网络中断。
              // 参数类错误（400、无图片返回）重试也是一样的结果，白等好几分钟。
              const transient = /HTTP 5\d\d|HTTP 429|timeout|timed out|abort|terminated|network|fetch failed|超时|限流/i.test(msg);
              if (!transient) {
                log(tag + ' ✘ 非瞬时故障，不重试：' + msg.slice(0, 160));
                break;
              }
              // 网关偶发 429/500、上游额度抖动都可能只挂一张，重试比整组重来划算
              if (attempt < tries) {
                const backoff = 2500 * attempt;
                log(tag + ' ↻ 第 ' + attempt + ' 次失败（' + msg.slice(0, 120) +
                    '），' + Math.round(backoff / 1000) + 's 后重试');
                await pause(backoff);
              }
            }
          }
          if (lastErr) {
            errs.push('第' + (idx + 1) + '张：' + ((lastErr && lastErr.message) || lastErr));
            log(tag + ' ✘ 失败（已重试 ' + (tries - 1) + ' 次）：' + ((lastErr && lastErr.message) || lastErr));
          }
          inflight.delete(idx);
        }
      };
      const conc = Math.max(1, Math.min(CFG.GRID_CONCURRENCY, total));
      try {
        await Promise.all(Array.from({ length: conc }, worker));
      } finally {
        clearInterval(ticker);
      }

      const ok = keys.filter(Boolean);
      if (!ok.length) throw new Error(errs.join(' | ') || '全部失败');
      await setTask(taskId, {
        status: 'done',
        keys: ok,
        total: total,
        done: ok.length,
        createdAt: startedAt,
        started: true,
        heartbeat: Date.now(),
        finishedAt: Date.now(),
        model: lastModel,
        via: lastVia,
        errors: errs.slice(0, 5),
        prompt: String(ctx.extraPrompt || '').slice(0, 300)
      });
      log('任务完成', taskId, ok.length + '/' + total + ' 张', errs.length ? ('失败 ' + errs.length + ' 张') : '');
    } catch (e) {
      log('任务失败', taskId, e && e.message);
      await setTask(taskId, {
        status: 'failed',
        error: (e && e.message) || String(e),
        createdAt: startedAt,
        started: true,
        heartbeat: Date.now(),
        finishedAt: Date.now(),
        done: done,
        total: total
      });
    } finally {
      stopBeat();
    }
  }

  /* ---------------------------- 覆盖 PlatformClient ---------------------------- */

  PC.getToken = async function () { return CFG.KEY; };

  PC.getMe = async function () {
    return {
      balance: 999999,
      buyer_show_grid4_points: 4,
      unlimited: true,
      price: 1,
      displayName: '自建服务',
      email: '',
      videoPrices: null,
      refGroupPrice: 0,
      soutuiRefGroups: false,
      soutuiExtReplica: false,
      followOpsCopyPoints: 0,
      followOpsForceAiCopy: false
    };
  };

  // 上传主图：不落对象存储，直接转 dataURL 当 key
  PC.uploadMainImage = async function (blob) {
    if (!blob || typeof blob.arrayBuffer !== 'function') throw new Error('上传主图失败：拿到的不是文件');
    const raw = await blobToDataURL(blob);
    const small = await downscaleDataURL(raw, CFG.REF_MAX_SIDE, 0.9);
    log('主图转 dataURL 完成：原始 ' + Math.round(raw.length / 1024) + 'KB，参考图 ' +
        Math.round(small.length / 1024) + 'KB（长边 ≤' + CFG.REF_MAX_SIDE + '）');
    return small;
  };

  PC.genCopyScenes = async function (imageKey, token, buyerShow, rowScenes, productHint) {
    const ctx = { buyerShow: buyerShow === true, rowScenes: rowScenes === true, productHint: productHint || '' };
    const prompt = buildCopyPrompt(ctx);
    const errors = [];
    let parsed = null;
    let best = [];

    // 三个槽位各用一条文案，所以至少要有 3 条且互不重复；
    // 返回不足 3 条就换下一个模型补，避免三条发出去一模一样。
    const chatConfig = await textConfig();
    for (const model of chatConfig ? [chatConfig.model] : CFG.TEXT_MODELS) {
      try {
        const text = await chatText(model, prompt, undefined, chatConfig);
        const got = parseCopyJSON(text);
        if (!got) { errors.push(model + ' → 没返回合法 JSON'); continue; }
        parsed = got;
        const list = (Array.isArray(got.variants) ? got.variants : [])
          .map(normalizeCopyItem).filter(Boolean);
        const seen = new Set();
        const uniq = list.filter((c) => {
          const k = (c.title || '') + '|' + (c.body || '').slice(0, 40);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
        if (uniq.length > best.length) best = uniq;
        if (best.length >= 3) { log('文案生成成功，model=' + model, '变体 ' + best.length + ' 条'); break; }
        errors.push(model + ' → 只给了 ' + uniq.length + ' 条不重复文案（要 3 条）');
      } catch (e) {
        errors.push(model + ' → ' + e.message);
        if (!shouldTryNextModel(e)) continue;
      }
    }

    if (!parsed) {
      return { copies: [], scenes: [], product: null, httpStatus: 0, error: '全部文案模型失败：' + errors.join('; ') };
    }

    const copies = best.slice(0, 6);
    if (!copies.length) {
      log('⚠ 文案返回为空，搜推会回退商品标题');
    } else {
      copies.forEach((c, i) => log('文案 #' + (i + 1) + ' 标题「' + c.title + '」正文 ' + c.body.length +
        ' 字 话题 ' + (c.topics ? c.topics.split(/\s+/).filter(Boolean).length : 0) + ' 个'));
    }
    const scenes = Array.isArray(parsed.scenes) ? parsed.scenes.map((x) => String(x || '').trim()).filter(Boolean) : [];

    let product = null;
    const p = parsed.product;
    if (p && typeof p === 'object') {
      const out = {};
      if (typeof p.features === 'string' && p.features.trim()) out.features = p.features.trim();
      const w = typeof p.wearer === 'string' ? p.wearer.trim().toLowerCase() : '';
      if (['men', 'women', 'none'].indexOf(w) >= 0) out.wearer = w;
      if (typeof p.is_intimate === 'boolean') out.is_intimate = p.is_intimate;
      if (Object.keys(out).length) product = out;
    }

    return { copies: copies, scenes: scenes, product: product, httpStatus: 200 };
  };

  PC.genCopy = async function (imageKey, token, productHint) {
    const r = await PC.genCopyScenes(imageKey, token, false, false, productHint);
    return r.copies || [];
  };

  PC.generate = async function (inputKey, token, extraPrompt, refKey, variation, pid, product,
                                buyerShow, f88, rowSceneList, buyerModel, batch, customScene, opts) {
    const o = opts || {};
    // 每次开新任务前重读一次主体提示词：设置页保存后不必等 onChanged，
    // 也不必重载扩展，下一次出图就用新的
    try {
      const got = await chrome.storage.local.get(GUARD_KEY);
      const gv = got && got[GUARD_KEY];
      GUARD_TEXT = (typeof gv === 'string' && gv.trim()) ? gv.trim() : String(CFG.SUBJECT_GUARD || '').trim();
    } catch {}
    // 行场景（>=3 条）或买家秀/网格类，原平台一次任务出 9 张填满一个九宫格
    const rowScenes = Array.isArray(rowSceneList)
      ? rowSceneList.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 3)
      : [];
    // 出图张数：默认按九宫格一组 9 张出。
    // 原实现只有在 buyerShow/buyerModel/f88/行场景>=3 时才出 9 张，但搜推图文批量这几个字段都是 false，
    // 会导致一次只生成 1 张 → 取图 <3 张判失败 → 商品进 failed → 界面卡在「传图片空间·进行中」。
    // 现在改为：除非显式声明单图(o.single)，否则一律按一组出；张数仍可由 imagesPerGroup 覆盖。
    const wantN = Math.max(1, Math.min(9, Number(o.imagesPerGroup) || CFG.IMAGES_PER_GRID));
    const total = o.single === true ? 1 : wantN;
    const isGrid = total > 1;
    log('出图张数判定 total=' + total + ' isGrid=' + isGrid +
        ' [buyerShow=' + !!buyerShow + ' buyerModel=' + !!buyerModel + ' f88=' + !!f88 +
        ' rowScenes=' + rowScenes.length + ' replica=' + !!o.replica + ']');

    const taskId = 'local-' + uuid();
    const ctx = {
      inputKey: inputKey,
      extraPrompt: extraPrompt || '',
      refKey: refKey || '',
      product: product && typeof product === 'object' ? product : null,
      customScene: customScene || '',
      aspectRatio: (o.imageRatio || detailRatio(o) || CFG.ASPECT_RATIO),
      buyerShow: buyerShow === true,
      f88: f88 === true,
      total: total,
      rowScenes: rowScenes,
      perImagePrompts: Array.isArray(o.userImagePrompts)
        ? o.userImagePrompts.filter((x) => typeof x === 'string' && x.trim())
        : []
    };
    await setTask(taskId, { status: 'running', createdAt: Date.now(), keys: [], total: total, done: 0 });
    log('建任务 ' + taskId + ' pid=' + pid + ' batch=' + batch + ' 张数=' + total + (isGrid ? '（九宫格）' : '（单图）'));
    runImageJob(taskId, ctx);  // 不 await：让轮询自然看到 running → done
    return taskId;
  };

  function detailRatio(o) {
    const k = o && (o.ratio || o.image_ratio || o.aspect_ratio);
    return typeof k === 'string' && /^\d+:\d+$/.test(k) ? k : '';
  }

  // 契约必须和原版 getTaskOnce 完全一致：
  //   完成 → { status:'completed', imageKeys:[...] }
  //   失败 → { status:'failed', backendStatus:'failed'|'cancelled', err }
  //   进行中 → { status:'running', backendStatus:'queued'|'running' }
  // 界面只认 status==='completed' + imageKeys，返回 'done' 会被当成"还在跑"，永远卡在 0/N。
  PC.getTaskOnce = async function (taskId) {
    const t = await getTask(taskId);
    if (!t) return { status: 'failed', backendStatus: 'failed', err: '任务不存在或已过期，请重新生成' };

    if (t.status === 'done') {
      const keys = Array.isArray(t.keys) ? t.keys.filter(Boolean) : [];
      if (!keys.length) return { status: 'failed', backendStatus: 'failed', err: '完成但没有取到图片' };
      return {
        status: 'completed',
        imageKeys: keys,
        engineUsed: t.model || '',
        requestedEngine: t.model || '',
        partial: null
      };
    }

    if (t.status === 'failed') {
      return {
        status: 'failed',
        backendStatus: 'failed',
        err: t.error || '生成失败'
      };
    }

    // 看门狗：service worker 被浏览器挂起后任务会停在 running，给出明确失败而不是无限等待
    const beatAt = Math.max(t.heartbeat || 0, await gotBeat(taskId));
    const lastAt = beatAt || t.createdAt || 0;
    if (lastAt && Date.now() - lastAt > (CFG.STALL_MS || 300000)) {
      return {
        status: 'failed',
        backendStatus: 'failed',
        err: '生成中断（后台被浏览器休眠，' + Math.round((Date.now() - lastAt) / 1000) + 's 无进展）。请重新生成这一组'
      };
    }

    return {
      status: 'running',
      backendStatus: t.started ? 'running' : 'queued',
      image_total: t.total || 0,
      done_total: t.done || 0
    };
  };

  // 九宫格这条链路用的是 pollResult：内部循环轮询直到 done，返回图片 key 数组
  PC.pollResult = async function (taskId, token, opts) {
    const o = opts || {};
    const interval = o.intervalMs || 4000;
    const timeout = Math.max(o.timeoutMs || 300000, CFG.TASK_TIMEOUT_MS || 0);
    const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const onProgress = o.onProgress || function () {};
    let waited = 0;
    let attempt = 0;

    while (waited < timeout) {
      attempt++;
      const t = await getTask(taskId);
      if (!t) {
        const e = new Error('任务不存在或已过期，请重新生成');
        e.code = 'GEN_FAIL';
        throw e;
      }
      if (t.status === 'done') {
        onProgress(attempt, Math.round(waited / 1000), 'done');
        if (o.onResult) {
          try { o.onResult({ status: 'done', output_image_oss_keys: t.keys }); } catch {}
        }
        return t.keys;
      }
      if (t.status === 'failed') {
        const e = new Error(t.error || '出图失败');
        e.code = 'GEN_FAIL';
        throw e;
      }
      onProgress(attempt, Math.round(waited / 1000), 'running');
      await sleep(interval);
      waited += interval;
    }
    const e = new Error('出图轮询超时（' + Math.round(timeout / 1000) + 's）');
    e.code = 'TIMEOUT';
    throw e;
  };

  // 原平台的"提交幂等/续跑"机制：我们没有服务端，直接按"需要重新准备"处理
  PC.resumeSoutuiSubmission = async function () {
    const e = new Error('本地模式无需续跑，按新任务提交');
    e.code = 'SOUTUI_PREPARATION_REQUIRED';
    throw e;
  };
  PC.lookupSoutuiSubmission = async function () { return null; };
  PC.postSoutuiSubmission = async function () { return { ok: true }; };
  PC.selectSoutuiProtocolDetail = async function () { return { mode: 'legacy' }; };

  PC.imageUrl = function (key) {
    const k = String(key || '');
    if (k.indexOf('data:') === 0) return k;
    if (k.indexOf('http') === 0) return k;
    return k;
  };

  // 8.1) 平台侧的"生成媒体地址解析"：原实现是查 /api/public/generated-media/{key} 换真实 URL
  // 我们本地存的就是 dataURL / 图片直链，直接原样返回
  PC.resolvePublicMediaUrl = async function (key) {
    const k = String(key || '');
    if (!k) return '';
    return k;
  };

  // 8.2) AI 润色：原实现调 /api/search-material/polish-extra，返回 {source:'ai', word:'...'}
  PC.polishPrompt = async function (kind, text, token) {
    const src = String(text || '').trim();
    if (!src) return { source: 'fallback', word: '' };
    const prompt = [
      '把下面这句电商拍摄/画面描述润色得更具体、更有画面感，',
      '要求：保持原意，不夸大，不加价格促销词，20-60 个汉字，只输出润色后的那一句话，不要引号和解释。',
      '原句：' + src
    ].join('\n');
    const chatConfig = await textConfig();
    for (const model of chatConfig ? [chatConfig.model] : CFG.TEXT_MODELS) {
      try {
        let out = await chatText(model, prompt, '你是电商拍摄文案润色助手。只输出润色后的那一句话本身，不要 JSON、不要引号、不要解释。', chatConfig);
        out = String(out).trim();
        // 模型偶尔仍返回 JSON，兜一层
        if (out.charAt(0) === '{') {
          try {
            const o = JSON.parse(out);
            const first = Object.keys(o).map((k) => o[k]).find((v) => typeof v === 'string' && v.trim());
            if (first) out = String(first);
          } catch {}
        }
        out = out.replace(/^["'“”「」]|["'“”「」]$/g, '').replace(/\s*\n+\s*/g, ' ').trim();
        if (out) return { source: 'ai', word: out };
      } catch (e) {
        if (!shouldTryNextModel(e)) break;
      }
    }
    return { source: 'fallback', word: src };
  };

  // 8.3) 拆场景：原实现调 /api/search-material/split-scenes，返回 {scenes:[], style, source}
  PC.splitScenes = async function (text, token) {
    const src = String(text ?? '').trim();
    if (!src) return { scenes: [], style: '', source: 'fallback' };
    const prompt = [
      '把下面的拍摄描述拆成 2-4 个可单独使用的场景短语。',
      '要求：每条 6-14 个汉字，只描述场景/光线/背景，不出现人物动作和商品名；',
      '只输出 JSON：{"scenes":["场景1","场景2"],"style":"整体风格一句话"}',
      '原文：' + src
    ].join('\n');
    const chatConfig = await textConfig();
    for (const model of chatConfig ? [chatConfig.model] : CFG.TEXT_MODELS) {
      try {
        const obj = parseCopyJSON(await chatText(model, prompt, undefined, chatConfig));
        if (obj && Array.isArray(obj.scenes)) {
          const scenes = obj.scenes.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6);
          if (scenes.length) {
            return { scenes: scenes, style: String(obj.style || src).trim(), source: 'ai' };
          }
        }
      } catch (e) {
        if (!shouldTryNextModel(e)) break;
      }
    }
    return { scenes: [], style: src, source: 'fallback' };
  };

  PC.publishReport = async function () { return true; };
  PC.setPublishReport = async function () { return true; };
  PC.dashboardBeat = async function () { return {}; };
  PC.dashboardSummary = async function () { return {}; };
  PC.guangheEvent = async function () { return true; };
  PC.selectSoutuiProtocol = async function () { return { mode: 'legacy' }; };

  /* ---------------------------- 自检工具 ---------------------------- */
  // 在 service worker 控制台执行：await __localAiTest()
  globalThis.__localAiTest = async function () {
    const report = { base: null, mode: mode(), models: null, text: null, image: null };
    try {
      assertConfig();
      report.base = rootBase();
      try {
        const list = mode() === 'google'
          ? await getJSON(rootBase() + '/models?key=' + encodeURIComponent(CFG.KEY), {}, 15000)
          : await getJSON(rootBase() + '/models', authHeaders(), 15000);
        const names = ((list && list.data) || []).map((m) => m.id || m.name || '').filter(Boolean);
        report.models = { count: names.length, sample: names.slice(0, 40) };
      } catch (e) {
        report.models = { error: e.message };
      }
      try {
        const p = 'a red apple on a white table, product photo';
        const out = await generateImages(p, '', CFG.ASPECT_RATIO);
        report.image = { ok: true, model: out.model, via: out.via, count: out.imgs.length };
      } catch (e) {
        report.image = { ok: false, error: e.message };
      }
      try {
        const r = await PC.genCopyScenes('', CFG.KEY, false, false, '纯棉短袖T恤，白色');
        report.text = { ok: !!(r.copies && r.copies.length), sample: (r.copies || []).slice(0, 2), error: r.error };
      } catch (e) {
        report.text = { ok: false, error: e.message };
      }
    } catch (e) {
      report.error = e.message;
    }
    log('自检结果', report);
    return report;
  };

  // 版本号：一眼确认装的是哪一版（排查"改了没生效"时最先看这行）
  const BUILD = 'v15';
  log('★★★ 适配层 ' + BUILD + ' 已接管 PlatformClient（注入 45 组·童装锁儿童·兼容 r2 图床新直链）★★★ base=' + (isPlaceholder(CFG.BASE) ? '(未配置)' : rootBase()),
      'mode=' + mode(), '文案=' + CFG.TEXT_MODELS[0], '生图=' + CFG.IMAGE_MODELS[0],
      '参考图≤' + CFG.REF_MAX_SIDE + 'px 模型上限' + CFG.MAX_MODELS_TRY + '个');

  try {
    fetch('data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7')
      .then(function (r) { return r.blob(); })
      .then(function (b) { log('dataURL 取图自检通过，size=' + b.size); })
      .catch(function (e) { warn('dataURL 取图自检失败，图片回填可能不可用：', e && e.message); });
  } catch (e) {
    warn('dataURL 取图自检异常：', e && e.message);
  }

  // 参考图压缩与比例裁切都依赖这两个 API，缺了会静默跳过，提前报出来
  try {
    const okCanvas = typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function';
    (okCanvas ? log : warn)('图像处理能力：' + (okCanvas
      ? '正常（参考图压缩 + 比例裁切可用）'
      : '缺失！参考图不会压缩、比例也不会校正'));
  } catch {}
})();
