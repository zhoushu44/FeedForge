/* ============================================================================
 * server_ai_bridge.js
 *
 * 把 local_ai_patch.js 的「直连上游模型」换成「走后端账号服务」。
 *
 * 加载方式：background_mcp_loader.js 里 importScripts('background.js') 之后
 * 紧跟一句 importScripts('server_ai_bridge.js')，所以本文件的覆盖一定晚于
 * local_ai_patch.js，方法归属本文件。
 *
 * 三条铁律：
 *   1. 只要配置了账号服务源（soutuiAccountOrigin() 非空），本文件覆盖的每个
 *      方法都只走服务端；不读任何上游密钥、不碰上游地址、出错绝不回落到
 *      local_ai_patch 的直连实现。
 *   2. 返回值形状与 local_ai_patch.js 完全一致（调用方只认那些字段）。
 *   3. 不打印/不落盘提示词、图片字节、上游模型名、上游地址、服务端原始错误体。
 *
 * 服务端契约（account-server/generation.mjs + server.mjs）：
 *   storage soutuiAccountSession（其次 cookie soutui_account_session）→ Authorization: Bearer <value>
 *   GET  /api/me                                  → { account, display_name, balance_points, admin }
 *   GET  /api/generation/capabilities             → { kinds: { chat|image|video: {enabled, points} } }
 *   POST /api/generation/uploads  {mime_type,data_base64} → 201 { upload_id, mime_type, expires_in }
 *   POST /api/generation/jobs     {kind,request_id,input} → 202/200 { id, kind, points, state, result, error, pollAfterMs }
 *                                ★ 这个接口的 JSON 信封上限只有 4096 字节（generation.mjs），
 *                                  提示词上限却是 chat 8192 / 图片 2048，所以长提示词必须自己收口。
 *   GET  /api/generation/jobs/:id                 → 同上；succeeded 的 result.url 是免凭证签名直链
 * ==========================================================================*/
(function () {
  'use strict';

  const origin = (function () {
    try {
      return typeof globalThis.soutuiAccountOrigin === 'function' ? globalThis.soutuiAccountOrigin() : '';
    } catch { return ''; }
  })();

  // 没配账号服务源 = 旧的本地模式：本文件什么都不做，PC 上仍是 local_ai_patch 的实现。
  if (!origin) return;

  const PC = globalThis.PlatformClient;
  if (!PC) {
    try { console.warn('[server-ai] PlatformClient 未就绪，服务端生成未接管'); } catch {}
    return;
  }

  /* ------------------------------ 常量 ------------------------------ */
  const SESSION_COOKIE = 'soutui_account_session';
  const SESSION_KEY = 'soutuiAccountSession';
  const HTTP_TIMEOUT_MS = 20000;
  const UPLOAD_TIMEOUT_MS = 60000;
  const DEFAULT_POLL_MS = 4000;          // 与 local_ai_patch 的 pollResult 默认一致
  const DEFAULT_TIMEOUT_MS = 300000;     // 与 local_ai_patch 的 pollResult 默认一致
  const CHAT_POLL_MS = 1200;
  const LINK_REFRESH_MS = 45 * 60 * 1000; // 签名直链有效期约 1h，快过期前重取一次
  const TASK_TTL_MS = 2 * 60 * 60 * 1000;
  const TASK_PREFIX = 'serverAiTask.';
  const MAX_TASKS = 40;
  const IMAGE_PROMPT_LIMIT = 2048;       // 服务端：媒体提示词 ≤2048 UTF-8 字节
  const CHAT_PROMPT_LIMIT = 8192;        // 服务端：文案提示词 ≤8192 UTF-8 字节（但见下一行）
  // 服务端对创建任务这一个请求的 JSON 信封只认 4096 字节（generation.mjs maxJsonBytes），
  // 提示词再长也穿不过去，所以真正的上限是信封，而不是 8192。留 300 字节余量给
  // kind / request_id / JSON 标点与被转义的字符。
  const CHAT_ENVELOPE_BUDGET = 3800;
  const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;
  const IMAGES_PER_GROUP_MAX = 9;        // 素材中心一组九宫格
  const ASPECT_RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16'];
  const TERMINAL_STATES = ['succeeded', 'failed', 'review'];
  const REVIEW_MESSAGE = '结果待人工核对，点数暂未退还';
  const EMPTY_REVIEW_MESSAGE = '这次没有取到结果（未扣点），请重试';

  // 待核对的提示要跟点数对上：免费档（文案目前 0 点/次）被说成「点数暂未退还」，
  // 用户只会以为系统乱了。
  function reviewMessage(points) {
    return Number(points) > 0 ? REVIEW_MESSAGE : EMPTY_REVIEW_MESSAGE;
  }

  /* ------------------------------ 小工具 ------------------------------ */
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

  function uuid() {
    try { return crypto.randomUUID(); } catch {}
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function fail(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  // 只写安全信息：张数、状态、点数。绝不写提示词、图片字节、模型名、上游地址。
  function note(text) {
    const line = '[server-ai] ' + String(text || '');
    try { console.log(line); } catch {}
    try { if (typeof globalThis.persistRunLogLine === 'function') globalThis.persistRunLogLine(line); } catch {}
    try {
      if (chrome?.runtime?.sendMessage) chrome.runtime.sendMessage({ type: 'LOG', msg: line }, () => { void chrome.runtime.lastError; });
    } catch {}
  }

  function utf8Length(text) {
    let total = 0;
    for (const ch of String(text || '')) {
      const c = ch.codePointAt(0);
      total += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    }
    return total;
  }

  function clampBytes(text, max) {
    const source = String(text || '');
    if (utf8Length(source) <= max) return source;
    let out = '';
    let total = 0;
    for (const ch of source) {
      const c = ch.codePointAt(0);
      const size = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
      if (total + size > max) break;
      out += ch;
      total += size;
    }
    return out;
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  // 服务端按魔数判定图片类型，客户端也照同一套判定，避免声明与实际不一致被 415。
  function sniffMime(bytes) {
    if (!bytes || bytes.length < 12) return '';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.length >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
    return '';
  }

  /* ------------------------------ 会话与 HTTP ------------------------------ */
  // 插件内邮箱登录得到的令牌写在 storage 里；SameSite=Strict 的 Cookie 发不出扩展
  // 请求，所以它优先。没有才退回 Cookie（兼容用户在网页端登录过的情况）。
  async function storedToken() {
    try {
      const record = await chrome.storage.local.get(SESSION_KEY);
      const value = record && typeof record === 'object' ? record[SESSION_KEY] : '';
      return typeof value === 'string' && value && value.length <= 512 && !/\s/.test(value) ? value : '';
    } catch {
      return '';
    }
  }

  async function cookieToken() {
    try {
      const cookie = await chrome.cookies.get({ url: origin + '/', name: SESSION_COOKIE });
      return cookie && typeof cookie.value === 'string' ? cookie.value : '';
    } catch {
      return '';
    }
  }

  async function sessionToken() {
    const stored = await storedToken();
    if (stored) return stored;
    return cookieToken();
  }

  // 401 = 这个令牌已经没用了：清掉 storage 里的副本，面板会提示重新登录。
  async function forgetStoredToken() {
    try { await chrome.storage.local.remove(SESSION_KEY); } catch {}
  }

  // 同一个状态码在不同调用里含义不一样：413 对「上传参考图」是照片太大，
  // 对「提交对话」却是提示词太长（信封超限）。用户看到的必须是能照着做的那一句，
  // 也绝不透出服务端的原始错误体。
  function statusFailure(status, ctx) {
    const context = ctx && typeof ctx === 'object' ? ctx : {};
    // 只有真的带了参考图，才可以说「参考图」。文案 / 润色 / 拆场景都没有图。
    const hasReference = context.hasReference === true;
    const media = hasReference || context.kind === 'image' || context.kind === 'video';
    switch (status) {
      case 400: return fail('BAD_REQUEST', '服务端没有接受这次请求（未扣点），请调整后重试');
      case 401: return fail('NO_TOKEN', '登录已过期，请到个人中心重新登录');
      case 402: return fail('INSUFFICIENT_POINTS', '点数不足，请到个人中心充值');
      case 403: return fail('FORBIDDEN', '当前账号没有这个功能的权限');
      case 404: return fail('NOT_FOUND', '生成结果不存在或已过期');
      case 409: return fail('REQUEST_CONFLICT', '这次请求与上一次不一致，为避免重复扣点已停止；请重新发起');
      case 413: return hasReference
        ? fail('REF_TOO_LARGE', '参考图超过 6MB，请换一张更小的主图')
        : fail('PROMPT_TOO_LONG', media
          ? '这次提交的提示词太长，服务端没有收（未扣点）；请精简后重试'
          : '这次提交的内容太长，服务端没有收（未扣点）；请精简后重试');
      case 415: return hasReference
        ? fail('REF_FORMAT', '参考图格式不支持，只接受 PNG / JPEG / WebP')
        : fail('BAD_REQUEST', '服务端不接受这次提交的格式（未扣点），请调整后重试');
      case 429: return fail('RATE_LIMIT', '请求过于频繁，请稍后再试');
      default: return null;
    }
  }

  // 唯一的出口：带 storage 令牌（其次 cookie）→Bearer，不带凭证、不跟随跳转、不缓存。
  // 任何失败都翻译成用户能照着做的中文，绝不透出服务端原始错误体。
  async function request(path, options) {
    const opts = options || {};
    const feature = opts.feature || '生成';
    const token = await sessionToken();
    if (!token) throw fail('NO_TOKEN', '未登录个人中心，请先登录后再试');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(opts.timeoutMs) || HTTP_TIMEOUT_MS);
    let response;
    try {
      const headers = { Authorization: 'Bearer ' + token };
      if (opts.body) headers['Content-Type'] = 'application/json';
      response = await fetch(origin + path, {
        method: opts.body ? 'POST' : 'GET',
        headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: controller.signal
      });
    } catch {
      throw fail('NETWORK', '连不上个人中心，请检查网络后重试');
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 401) await forgetStoredToken();
    if (response.status === 503) throw fail('NOT_ENABLED', '服务端未启用' + feature);
    const rejected = statusFailure(response.status, opts);
    if (rejected) throw rejected;
    if (!response.ok) throw fail('SERVER_ERROR', '服务端暂时不可用（HTTP ' + response.status + '），请稍后重试');
    try {
      const data = await response.json();
      if (!data || typeof data !== 'object') throw new Error('empty');
      return data;
    } catch {
      throw fail('PARSE_ERROR', '服务端返回无法解析，请稍后重试');
    }
  }

  /* ------------------------------ 任务（job） ------------------------------ */
  function normalizeJob(value) {
    if (!value || typeof value !== 'object') throw fail('PARSE_ERROR', '服务端没有返回任务编号，请重试');
    const id = typeof value.id === 'string' ? value.id : '';
    if (!/^[0-9a-f-]{36}$/.test(id)) throw fail('PARSE_ERROR', '服务端没有返回任务编号，请重试');
    const state = typeof value.state === 'string' ? value.state : '';
    if (!['running', 'succeeded', 'failed', 'review'].includes(state)) throw fail('PARSE_ERROR', '服务端任务状态异常，请稍后重试');
    return {
      id,
      kind: typeof value.kind === 'string' ? value.kind : '',
      points: Number.isFinite(value.points) ? Number(value.points) : 0,
      state,
      result: value.result && typeof value.result === 'object' ? value.result : null,
      error: value.error && typeof value.error === 'object' ? value.error : null,
      pollAfterMs: Number.isFinite(value.pollAfterMs) ? Number(value.pollAfterMs) : 0
    };
  }

  const FEATURE_OF_KIND = { chat: '文案', image: '生图', video: '视频' };

  // 网络抖动可以重发，但永远用同一个 request_id：服务端按 request_id 重放原任务，
  // 不会重复扣点。别的错误（402/503/409…）一律不重试。
  async function postJob(kind, requestId, input) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const data = await request('/api/generation/jobs', {
          body: { kind, request_id: requestId, input },
          feature: FEATURE_OF_KIND[kind] || '生成',
          kind
        });
        return normalizeJob(data);
      } catch (error) {
        lastError = error;
        if (error?.code !== 'NETWORK' || attempt === 2) throw error;
        await sleep(600 * (attempt + 1));
      }
    }
    throw lastError;
  }

  async function getJob(jobId) {
    const data = await request('/api/generation/jobs/' + encodeURIComponent(String(jobId)), { feature: '生成' });
    return normalizeJob(data);
  }

  /* ------------------------------ 提示词 ------------------------------ */
  // 与 local_ai_patch.js 的 SUBJECT_GUARD 同文：设置页/控制台把 storage.liteImageGuard
  // 写成别的值就优先用 storage 的（和补丁的行为一致）。
  const DEFAULT_GUARD = '画面中的人物必须是 3-12 岁儿童：头身比约 1:5~1:6，圆脸、肩膀窄、儿童体态，'
    + '严禁出现成年人、青少年或成年模特的脸和身材；如果参考图里是成人穿着这件衣服，'
    + '只参考服装的款式、颜色、图案、版型，必须重新画成儿童穿着，不要把成人的脸和身体照搬过来；'
    + '儿童站姿坐姿自然大方，不做成人化的性感或摆拍姿势';

  const DIVERSITY = ['正面全身', '侧身四十五度', '背面全身', '半身近景', '面料与印花细节特写',
    '平铺俯拍', '坐姿抓拍', '行走中抓拍', '低角度仰拍'];

  async function guardText() {
    try {
      const got = await chrome.storage.local.get('liteImageGuard');
      const value = got && got.liteImageGuard;
      if (typeof value === 'string' && value.trim()) return value.trim();
    } catch {}
    return DEFAULT_GUARD;
  }

  // 服务端对提示词有字节上限：先按优先级削可变段落，再兜底硬截断。
  function fitPrompt(parts, limit) {
    const pieces = parts.filter((part) => part && String(part.text || '').trim());
    const join = () => pieces.map((part) => String(part.text).replace(/[。.，,；;]+$/, '')).join('。') + '。';
    let text = join();
    for (let guard = 0; guard < 24 && utf8Length(text) > limit; guard += 1) {
      const candidate = pieces
        .filter((part) => part.shrink)
        .sort((a, b) => (a.shrink - b.shrink) || (utf8Length(b.text) - utf8Length(a.text)))[0];
      if (!candidate) break;
      const size = utf8Length(candidate.text);
      if (size <= 32) { candidate.shrink = 0; continue; }
      candidate.text = clampBytes(candidate.text, Math.floor(size * 0.65));
      text = join();
    }
    return clampBytes(text, limit);
  }

  // 与 local_ai_patch.js 的 buildImagePrompt 同构：同一批参数 → 同一类提示词。
  function buildImagePrompt(ctx, idx, guard) {
    const i = Math.max(0, Number(idx) || 0);
    const total = Math.max(1, Number(ctx.total) || 1);
    const parts = [];
    parts.push({ text: '以参考图中的商品为主体，生成一张电商展示图' });
    parts.push({ text: '必须严格保持商品的款式、颜色、图案、版型、logo 与参考图一致，不要改变商品本身的外观' });
    const text = String(guard || '').trim();
    const isKid = /儿童|童装|小孩|宝宝|婴|幼儿|学生/.test(text);
    if (text) parts.push({ text: '人物与主体（最高优先级，必须遵守）：' + text, shrink: 3 });
    const per = (ctx.perImagePrompts || [])[i];
    if (per) parts.push({ text: String(per).trim(), shrink: 1 });
    if (ctx.extraPrompt) parts.push({ text: String(ctx.extraPrompt).trim(), shrink: 1 });
    if (ctx.product) {
      if (ctx.product.features) parts.push({ text: '商品特征：' + ctx.product.features, shrink: 2 });
      if (isKid) {
        if (ctx.product.wearer === 'none') parts.push({ text: '画面以儿童模特穿着该商品为主；确实不适合上身的单品可平铺或挂拍展示，但仍不得出现成人的手或身体' });
      } else {
        if (ctx.product.wearer === 'women') parts.push({ text: '模特为女性' });
        if (ctx.product.wearer === 'men') parts.push({ text: '模特为男性' });
        if (ctx.product.wearer === 'none') parts.push({ text: '画面不放人物，只拍商品' });
      }
    }
    const scenes = ctx.rowScenes || [];
    const scene = scenes.length ? scenes[i % scenes.length] : '';
    if (scene) parts.push({ text: '场景：' + scene, shrink: 1 });
    else if (ctx.customScene) parts.push({ text: '场景：' + String(ctx.customScene).trim(), shrink: 1 });
    if (total > 1) parts.push({ text: '构图：' + DIVERSITY[i % DIVERSITY.length] + '，与同组其他张在视角和景别上要有明显区别' });
    if (ctx.aspectRatio) parts.push({ text: '画面比例 ' + ctx.aspectRatio });
    parts.push({ text: '画面干净、光线自然、分辨率清晰，适合电商素材中心展示，不要出现文字和水印' });
    if (isKid) parts.push({ text: '再次确认：画面里的人是儿童，不是成年人', shrink: 2 });
    return fitPrompt(parts, IMAGE_PROMPT_LIMIT);
  }

  // 与 local_ai_patch.js 的 buildCopyPrompt 同构。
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

  function parseJsonObject(text) {
    let source = String(text || '').trim();
    if (!source) return null;
    source = source.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
    const start = source.indexOf('{');
    const end = source.lastIndexOf('}');
    if (start >= 0 && end > start) source = source.slice(start, end + 1);
    try {
      const value = JSON.parse(source);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  // 与 local_ai_patch.js 的 normalizeCopyItem 同构（搜推 S8c 直接读 title/body/topics）。
  function normalizeCopyItem(item) {
    if (item && typeof item === 'object') {
      const title = String(item.title || item.headline || '').trim();
      let body = String(item.body || item.content || item.text || item.desc || '').trim();
      let topics = item.topics || item.tags || '';
      if (Array.isArray(topics)) {
        topics = topics.map((t) => String(t || '').trim()).filter(Boolean)
          .map((t) => (t.charAt(0) === '#' ? t : '#' + t)).join(' ');
      } else {
        topics = String(topics || '').trim();
      }
      if (!title && !body) return null;
      return { title: title.slice(0, 30), body: body.slice(0, 1000), topics: topics.slice(0, 200) };
    }
    const source = String(item || '').trim();
    if (!source) return null;
    const first = (source.split(/[。！!？?\n]/)[0] || source).trim();
    const title = first.slice(0, 18);
    const body = (source.length > title.length ? source.slice(title.length) : source).replace(/^[，,。；;、\s]+/, '');
    return { title, body: body.slice(0, 1000), topics: '' };
  }

  /* ------------------------------ 参考图 ------------------------------ */
  function fetchableUrl(value) {
    const text = String(value || '');
    if (/^data:image\//i.test(text)) return text;
    if (/^https?:\/\//i.test(text)) return text;
    return '';
  }

  // 主图/参考图在补丁里都是 uploadMainImage 产出的 data URL；万一上游给的是直链也能取。
  function resolveReference(raw) {
    const key = String(raw || '');
    if (!key) return '';
    let resolved = key;
    try { resolved = String(PC.imageUrl(key) || key); } catch { resolved = key; }
    return fetchableUrl(resolved) || fetchableUrl(key);
  }

  async function readImageBytes(source) {
    if (/^data:/i.test(source)) {
      const match = /^data:([^;,]*)(;base64)?,(.*)$/is.exec(source);
      if (!match) throw fail('REF_FORMAT', '参考图数据无法识别，请换一张商品主图');
      if (!match[2]) throw fail('REF_FORMAT', '参考图不是 base64 数据，请换一张商品主图');
      let bytes;
      try { bytes = base64ToBytes(match[3].replace(/\s+/g, '')); } catch { throw fail('REF_FORMAT', '参考图数据无法识别，请换一张商品主图'); }
      const mime = sniffMime(bytes);
      if (!mime) throw fail('REF_FORMAT', '参考图格式不支持，只接受 PNG / JPEG / WebP');
      return { mime, bytes };
    }
    let response;
    try {
      response = await fetch(source, { credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' });
    } catch {
      throw fail('REF_FETCH', '参考图取不到（网络错误），请换一张商品主图后重试');
    }
    if (!response.ok) throw fail('REF_FETCH', '参考图取不到（HTTP ' + response.status + '），请换一张商品主图后重试');
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const mime = sniffMime(bytes);
    if (!mime) throw fail('REF_FORMAT', '参考图格式不支持，只接受 PNG / JPEG / WebP');
    return { mime, bytes };
  }

  // 主图原图可能超 6MB，先在扩展内压一次（service worker 里有 createImageBitmap/OffscreenCanvas）。
  async function shrinkImage(bytes, mime) {
    try {
      if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function' || typeof Blob !== 'function') return null;
      const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
      const longest = Math.max(bitmap.width || 0, bitmap.height || 0);
      const scale = longest > 1536 ? 1536 / longest : 1;
      const width = Math.max(1, Math.round((bitmap.width || 1) * scale));
      const height = Math.max(1, Math.round((bitmap.height || 1) * scale));
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
      const shrunk = new Uint8Array(await blob.arrayBuffer());
      return shrunk.length ? { mime: 'image/jpeg', bytes: shrunk } : null;
    } catch {
      return null;
    }
  }

  async function uploadReference(source) {
    let image = await readImageBytes(source);
    if (image.bytes.byteLength > MAX_UPLOAD_BYTES) {
      const shrunk = await shrinkImage(image.bytes, image.mime);
      if (!shrunk || shrunk.bytes.byteLength > MAX_UPLOAD_BYTES) throw fail('REF_TOO_LARGE', '参考图超过 6MB，请换一张更小的主图');
      image = shrunk;
    }
    const created = await request('/api/generation/uploads', {
      body: { mime_type: image.mime, data_base64: bytesToBase64(image.bytes) },
      timeoutMs: UPLOAD_TIMEOUT_MS,
      feature: '生图',
      kind: 'image',
      hasReference: true
    });
    const uploadId = created && typeof created.upload_id === 'string' ? created.upload_id : '';
    if (!/^[0-9a-f-]{36}$/.test(uploadId)) throw fail('PARSE_ERROR', '参考图上传没有返回编号，请重试');
    return uploadId;
  }

  /* ------------------------------ 任务登记 ------------------------------ */
  // taskId → { kind, total, createdAt, jobs:[{ idx, requestId, jobId, state, result, error, pollAfterMs }] }
  // 内存为主（要求的小映射表），storage 里放一份只有不透明编号的副本：
  // service worker 被浏览器挂起后轮询还能接着查，不用重新扣点。
  const tasks = new Map();

  async function remember(taskId, record) {
    tasks.set(taskId, record);
    while (tasks.size > MAX_TASKS) {
      const oldest = tasks.keys().next().value;
      if (oldest === undefined) break;
      tasks.delete(oldest);
    }
    try {
      await chrome.storage.local.set({
        [TASK_PREFIX + taskId]: {
          kind: record.kind,
          total: record.total,
          createdAt: record.createdAt,
          jobs: record.jobs.map((job) => ({ idx: job.idx, requestId: job.requestId, jobId: job.jobId }))
        }
      });
    } catch {}
    return record;
  }

  async function loadTask(taskId) {
    const key = String(taskId || '');
    if (!key) return null;
    const cached = tasks.get(key);
    if (cached) return cached;
    let saved = null;
    try {
      const storeKey = TASK_PREFIX + key;
      const got = await chrome.storage.local.get(storeKey);
      saved = got && got[storeKey];
    } catch {
      return null;
    }
    if (!saved || typeof saved !== 'object' || !Array.isArray(saved.jobs) || !saved.jobs.length) return null;
    if (Date.now() - Number(saved.createdAt || 0) > TASK_TTL_MS) return null;
    const record = {
      kind: typeof saved.kind === 'string' ? saved.kind : 'image',
      total: Math.max(1, Number(saved.total) || saved.jobs.length),
      createdAt: Number(saved.createdAt) || Date.now(),
      jobs: saved.jobs
        .filter((job) => job && typeof job === 'object')
        .map((job) => ({
          idx: Number(job.idx) || 0,
          requestId: String(job.requestId || ''),
          jobId: String(job.jobId || ''),
          state: job.jobId ? 'running' : 'failed',
          result: null,
          error: job.jobId ? null : { code: 'SUBMIT_FAILED' },
          pollAfterMs: 0
        }))
    };
    tasks.set(key, record);
    return record;
  }

  function signedUrl(entry) {
    const path = entry && entry.result && typeof entry.result.url === 'string' ? entry.result.url : '';
    if (!path) return '';
    if (/^https?:\/\//i.test(path)) return path;
    if (path.charAt(0) === '/') return origin + path;
    return '';
  }

  function failureMessage(code) {
    switch (String(code || '')) {
      case 'MODEL_INPUT_INVALID': return '服务端没有接受这张参考图或提示词（本次未扣点）；换一张主图或精简提示词后重试';
      case 'MODEL_UPSTREAM_UNKNOWN': return '生成结果未取回，未扣点；请重新生成这一组';
      case 'MODEL_NOT_DISPATCHED': return '生成没有提交到模型，未扣点；请重新生成';
      case 'MODEL_NOT_FOUND': return '生成任务已不存在或已过期，请重新生成';
      case 'INSUFFICIENT_POINTS': return '点数不足，请到个人中心充值';
      case 'NOT_ENABLED': return '服务端未启用生图';
      case 'NO_TOKEN': return '登录已过期，请到个人中心重新登录';
      case 'RESULT_LINK_MISSING': return '图片已生成但结果地址没取回，请重试或联系管理员';
      default: return '生成失败，未扣点；请重新生成这一组';
    }
  }

  async function refreshEntry(entry) {
    if (!entry || typeof entry !== 'object') return { transient: false };
    if (!entry.jobId) {
      if (!entry.state) entry.state = 'failed';
      if (!entry.error) entry.error = { code: 'SUBMIT_FAILED' };
      return { transient: false };
    }
    if (TERMINAL_STATES.includes(entry.state)) {
      if (entry.state !== 'succeeded') return { transient: false };
      // 签名直链约 1h 过期：快到期时重取一次，其余情况直接用缓存。
      if (entry.urlAt && Date.now() - entry.urlAt < LINK_REFRESH_MS) return { transient: false };
    }
    try {
      const job = await getJob(entry.jobId);
      entry.state = job.state;
      entry.result = job.result;
      entry.error = job.error;
      entry.pollAfterMs = job.pollAfterMs;
      entry.points = job.points;
      if (job.state === 'succeeded') entry.urlAt = Date.now();
      return { transient: false };
    } catch (error) {
      if (error?.code === 'NETWORK' || error?.code === 'SERVER_ERROR') return { transient: true };
      // 登录过期只是「现在查不了」：不动记录，重新登录后同一个任务还能接着取图。
      if (error?.code === 'NO_TOKEN') return { transient: false, authLost: true };
      if (error?.code === 'NOT_FOUND') {
        entry.state = 'failed';
        entry.error = { code: 'MODEL_NOT_FOUND' };
        return { transient: false };
      }
      return { transient: true };
    }
  }

  // 汇总一个任务：形状对齐 local_ai_patch 的 getTaskOnce。
  async function inspectTask(record) {
    const entries = Array.isArray(record.jobs) ? record.jobs : [];
    const outcomes = await Promise.all(entries.map((entry) => refreshEntry(entry)));
    if (outcomes.some((outcome) => outcome && outcome.authLost)) {
      return { kind: 'failed', err: '登录已过期，请到个人中心重新登录' };
    }
    const total = Math.max(1, Number(record.total) || entries.length || 1);
    const keys = [];
    let running = false;
    let review = false;
    let submitted = false;
    let firstFailure = null;
    let pollAfterMs = 0;
    for (const entry of entries) {
      if (entry.jobId) submitted = true;
      if (Number(entry.pollAfterMs) > 0) pollAfterMs = Math.max(pollAfterMs, Number(entry.pollAfterMs));
      if (entry.state === 'succeeded') {
        const url = signedUrl(entry);
        if (url) keys.push(url);
        else firstFailure = firstFailure || { code: 'RESULT_LINK_MISSING' };
      } else if (entry.state === 'review') {
        review = true;
      } else if (entry.state === 'failed') {
        firstFailure = firstFailure || { code: (entry.error && entry.error.code) || 'SUBMIT_FAILED' };
      } else {
        running = true;
      }
    }
    if (keys.length && !running) {
      let notice = '';
      if (keys.length < total) {
        const short = entries.find((entry) => entry.state !== 'succeeded');
        const code = (short && short.error && short.error.code) || '';
        const why = code === 'INSUFFICIENT_POINTS' ? '点数不足，已停止后续生成'
          : code === 'NOT_ENABLED' ? '服务端未启用生图'
            : code === 'NO_TOKEN' ? '登录已过期'
              : '部分图片没有出成功';
        notice = '本组应出 ' + total + ' 张，实际取回 ' + keys.length + ' 张（' + why + '）';
      }
      return {
        kind: 'completed',
        imageKeys: keys,
        points: entries.reduce((sum, entry) => sum + (Number(entry.points) || 0), 0),
        delivered: keys.length,
        expected: total,
        notice,
        pollAfterMs
      };
    }
    if (running) {
      return {
        kind: 'running',
        backendStatus: submitted ? 'running' : 'queued',
        imageTotal: total,
        doneTotal: keys.length,
        pollAfterMs
      };
    }
    if (review) {
      const held = entries.reduce((sum, entry) => sum + (Number(entry.points) || 0), 0);
      return { kind: 'review', err: reviewMessage(held) };
    }
    return { kind: 'failed', err: failureMessage(firstFailure && firstFailure.code) };
  }

  function markNoted(record, state) {
    if (!record || record.noted === state) return;
    record.noted = state;
    if (state === 'completed') note('任务完成：取回 ' + (record.jobs || []).filter((job) => job.state === 'succeeded').length + ' 张');
    else if (state === 'review') note('任务待人工核对（点数暂未退还）');
    else if (state === 'failed') note('任务失败（未扣点）');
  }

  /* ------------------------------ 覆盖 PlatformClient ------------------------------ */

  // 直连上游的令牌在服务端模式下不再存在。这里返回空串：调用方仍能正常走到
  // 本文件的覆盖方法（它们不需要 token），而任何残留的上游调用都拿不到可用凭证。
  PC.getToken = async function () { return ''; };

  PC.getMe = async function () {
    const account = await request('/api/me', { feature: '账号' });
    const displayName = typeof account.display_name === 'string' ? account.display_name
      : typeof account.displayName === 'string' ? account.displayName : '';
    return {
      balance: Number(account.balance_points) || 0,
      buyer_show_grid4_points: 4,
      // 点数由服务端在每次生成时校验；这里保持不限，避免插件按旧的客户端
      // 单价估算把商品提前判成「点数不够」而跳过（真实扣点与拦截都在服务端）。
      unlimited: true,
      price: 1,
      displayName,
      account: typeof account.account === 'string' ? account.account : '',
      videoPrices: null,
      refGroupPrice: 0,
      soutuiRefGroups: false,
      soutuiExtReplica: false,
      followOpsCopyPoints: 0,
      followOpsForceAiCopy: false
    };
  };

  PC.generate = async function (inputKey, token, extraPrompt, refKey, variation, pid, product,
                                buyerShow, f88, rowSceneList, buyerModel, batch, customScene, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const rowScenes = Array.isArray(rowSceneList)
      ? rowSceneList.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 3)
      : [];
    const want = Math.max(1, Math.min(IMAGES_PER_GROUP_MAX, Math.floor(Number(o.imagesPerGroup) || IMAGES_PER_GROUP_MAX)));
    const total = o.single === true ? 1 : want;
    const ctx = {
      inputKey: String(inputKey || ''),
      extraPrompt: String(extraPrompt || ''),
      refKey: String(refKey || ''),
      product: product && typeof product === 'object' ? product : null,
      customScene: String(customScene || ''),
      aspectRatio: aspectRatioOf(o),
      total,
      rowScenes,
      perImagePrompts: Array.isArray(o.userImagePrompts)
        ? o.userImagePrompts.filter((x) => typeof x === 'string' && x.trim())
        : []
    };
    const taskId = 'srv-' + uuid();
    // 同一个用户动作（同一个 submissionNonce）重发时复用同一批 request_id：
    // 服务端按 request_id 重放原任务，不会二次扣点。
    const identity = taskIdentity(o, taskId);
    const guard = await guardText();
    // 参考图整组只上传一次，9 张图共用同一个 upload_id。
    // inputKey 可能是 data URL、http 地址，也可能是 uploadMainImage 交回的 upload_id。
    const uploadId = (await referenceUploadId(ctx.inputKey, '参考图'))
      || (await referenceUploadId(ctx.refKey, '参考图'));
    const jobs = [];
    for (let idx = 0; idx < total; idx += 1) {
      const requestId = requestIdFor(identity, idx);
      const input = { prompt: buildImagePrompt(ctx, idx, guard) };
      if (ctx.aspectRatio) input.aspect_ratio = ctx.aspectRatio;
      if (uploadId) input.reference_upload_id = uploadId;
      try {
        const job = await postJob('image', requestId, input);
        jobs.push({
          idx,
          requestId,
          jobId: job.id,
          state: job.state,
          result: job.result,
          error: job.error,
          pollAfterMs: job.pollAfterMs,
          points: job.points
        });
      } catch (error) {
        // 一张都还没建起来 → 直接把真实原因抛给界面（点数不足/未启用…）
        if (!jobs.length) throw error;
        // 已经建了一部分 → 记一条失败的占位，轮询时按「部分交付」如实汇报
        jobs.push({ idx, requestId, jobId: '', state: 'failed', error: { code: error.code || 'SUBMIT_FAILED' }, pollAfterMs: 0 });
        break;
      }
    }
    await remember(taskId, { kind: 'image', total, createdAt: Date.now(), jobs });
    note('建组 ' + taskId + '：' + total + ' 张' + (uploadId ? '（带参考图）' : '（纯提示词）')
      + '，比例 ' + (ctx.aspectRatio || '默认'));
    return taskId;
  };

  function taskIdentity(opts, taskId) {
    const nonce = typeof opts?.submissionNonce === 'string' ? opts.submissionNonce.trim() : '';
    return /^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$/.test(nonce) ? 'n' + nonce : taskId;
  }

  function requestIdFor(identity, idx) {
    const id = String(identity) + '-' + String(idx);
    return id.length > 128 ? id.slice(id.length - 128) : id;
  }

  function aspectRatioOf(opts) {
    const raw = String((opts && (opts.imageRatio || opts.ratio || opts.image_ratio || opts.aspect_ratio)) || '').trim();
    if (ASPECT_RATIOS.includes(raw)) return raw;
    const match = /^(\d{1,4}):(\d{1,4})$/.exec(raw);
    if (match && Number(match[1]) > 0 && Number(match[2]) > 0) {
      const wanted = Math.log(Number(match[1]) / Number(match[2]));
      let best = '3:4';
      let gap = Infinity;
      for (const ratio of ASPECT_RATIOS) {
        const [width, height] = ratio.split(':').map(Number);
        const diff = Math.abs(Math.log(width / height) - wanted);
        if (diff < gap) { gap = diff; best = ratio; }
      }
      return best;
    }
    return '3:4'; // 与 local_ai_patch 的默认比例一致
  }

  PC.getTaskOnce = async function (taskId) {
    const record = await loadTask(taskId);
    if (!record) return { status: 'failed', backendStatus: 'failed', err: '任务不存在或已过期，请重新生成' };
    const state = await inspectTask(record);
    if (state.kind === 'completed') {
      markNoted(record, 'completed');
      return {
        status: 'completed',
        imageKeys: state.imageKeys,
        points_charged: Number(state.points) || 0,
        engineUsed: '',
        requestedEngine: '',
        partial: state.delivered < state.expected
          ? { delivered: state.delivered, expected: state.expected, notice: state.notice }
          : null
      };
    }
    if (state.kind === 'review') {
      markNoted(record, 'review');
      return { status: 'failed', backendStatus: 'review', err: state.err };
    }
    if (state.kind === 'failed') {
      markNoted(record, 'failed');
      return { status: 'failed', backendStatus: 'failed', err: state.err };
    }
    return {
      status: 'running',
      backendStatus: state.backendStatus,
      image_total: state.imageTotal,
      done_total: state.doneTotal
    };
  };

  PC.pollResult = async function (taskId, token, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const interval = Math.max(500, Number(o.intervalMs) || DEFAULT_POLL_MS);
    const timeout = Math.max(1000, Number(o.timeoutMs) || DEFAULT_TIMEOUT_MS);
    const sleepFn = typeof o.sleep === 'function' ? o.sleep : sleep;
    const onProgress = typeof o.onProgress === 'function' ? o.onProgress : function () {};
    const record = await loadTask(taskId);
    if (!record) throw fail('GEN_FAIL', '任务不存在或已过期，请重新生成');
    let waited = 0;
    let attempt = 0;
    while (waited < timeout) {
      attempt += 1;
      const state = await inspectTask(record);
      if (state.kind === 'completed') {
        onProgress(attempt, Math.round(waited / 1000), 'done');
        if (typeof o.onResult === 'function') {
          // 白底图/场景图/视频的调用方还要读 output_urls 与 points_charged。
          const urls = {};
          state.imageKeys.forEach((key, index) => { urls[String(index)] = key; });
          try {
            o.onResult({
              status: 'done',
              output_image_oss_keys: state.imageKeys,
              output_urls: urls,
              task_id: taskId,
              points_charged: Number(state.points) || 0
            });
          } catch {}
        }
        markNoted(record, 'completed');
        return state.imageKeys;
      }
      if (state.kind === 'review') {
        markNoted(record, 'review');
        throw fail('RESULT_UNVERIFIED', state.err);
      }
      if (state.kind === 'failed') {
        markNoted(record, 'failed');
        throw fail('GEN_FAIL', state.err);
      }
      onProgress(attempt, Math.round(waited / 1000), 'running');
      // 服务端给的 pollAfterMs 是最小间隔，客户端的 intervalMs 也不能比它更密。
      const wait = Math.max(interval, Number(state.pollAfterMs) || 0);
      await sleepFn(wait);
      waited += wait;
    }
    throw fail('TIMEOUT', '出图轮询超时（' + Math.round(timeout / 1000) + 's）');
  };

  PC.genCopyScenes = async function (imageKey, token, buyerShow, rowScenes, productHint) {
    const prompt = buildCopyPrompt({
      buyerShow: buyerShow === true,
      rowScenes: rowScenes === true,
      productHint: String(productHint || '')
    });
    const text = await runChat(prompt, '文案');
    const parsed = parseJsonObject(text);
    if (!parsed) {
      note('文案返回不是合法 JSON，未采用');
      return { copies: [], scenes: [], product: null, httpStatus: 0, error: '服务端文案返回不是合法 JSON，请重试' };
    }
    const list = (Array.isArray(parsed.variants) ? parsed.variants : []).map(normalizeCopyItem).filter(Boolean);
    const seen = new Set();
    const unique = [];
    for (const item of list) {
      const key = (item.title || '') + '|' + (item.body || '').slice(0, 40);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(item);
    }
    const scenes = Array.isArray(parsed.scenes)
      ? parsed.scenes.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    let product = null;
    const raw = parsed.product;
    if (raw && typeof raw === 'object') {
      const out = {};
      if (typeof raw.features === 'string' && raw.features.trim()) out.features = raw.features.trim();
      const wearer = typeof raw.wearer === 'string' ? raw.wearer.trim().toLowerCase() : '';
      if (['men', 'women', 'none'].includes(wearer)) out.wearer = wearer;
      if (typeof raw.is_intimate === 'boolean') out.is_intimate = raw.is_intimate;
      if (Object.keys(out).length) product = out;
    }
    note('文案完成：' + unique.length + ' 条，场景 ' + scenes.length + ' 个');
    return { copies: unique.slice(0, 6), scenes, product, httpStatus: 200 };
  };

  PC.genCopy = async function (imageKey, token, productHint) {
    const result = await PC.genCopyScenes(imageKey, token, false, false, productHint);
    return result.copies || [];
  };

  PC.polishPrompt = async function (kind, text, token) {
    const source = String(text || '').trim();
    if (!source) return { source: 'fallback', word: '' };
    const prompt = [
      '把下面这句电商拍摄/画面描述润色得更具体、更有画面感，',
      '要求：保持原意，不夸大，不加价格促销词，20-60 个汉字，只输出润色后的那一句话，不要引号和解释。',
      '原句：' + source
    ].join('\n');
    const raw = await runChat(prompt, '文案');
    let out = String(raw || '').trim();
    if (out.charAt(0) === '{') {
      const parsed = parseJsonObject(out);
      if (parsed) {
        const first = Object.keys(parsed).map((key) => parsed[key]).find((value) => typeof value === 'string' && value.trim());
        if (first) out = String(first);
      }
    }
    out = out.replace(/^["'“”「」]|["'“”「」]$/g, '').replace(/\s*\n+\s*/g, ' ').trim();
    if (!out) return { source: 'fallback', word: source };
    return { source: 'ai', word: out };
  };

  PC.splitScenes = async function (text, token) {
    const source = String(text ?? '').trim();
    if (!source) return { scenes: [], style: '', source: 'fallback' };
    const prompt = [
      '把下面的拍摄描述拆成 2-4 个可单独使用的场景短语。',
      '要求：每条 6-14 个汉字，只描述场景/光线/背景，不出现人物动作和商品名；',
      '只输出 JSON：{"scenes":["场景1","场景2"],"style":"整体风格一句话"}',
      '原文：' + source
    ].join('\n');
    const parsed = parseJsonObject(await runChat(prompt, '文案'));
    if (parsed && Array.isArray(parsed.scenes)) {
      const scenes = parsed.scenes.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6);
      if (scenes.length) return { scenes, style: String(parsed.style || source).trim(), source: 'ai' };
    }
    return { scenes: [], style: source, source: 'fallback' };
  };

  // 绝对 http(s) 直链原样返回；相对 /api/… 补上账号服务源；其余（老式 oss key）原样返回。
  PC.imageUrl = function (key) {
    const text = String(key || '');
    if (!text) return '';
    if (/^data:/i.test(text)) return text;
    if (/^https?:\/\//i.test(text)) return text;
    if (text.charAt(0) === '/' && text.charAt(1) !== '/') return origin + text;
    return text;
  };

  // 平台侧「生成媒体地址解析」：服务端给的签名直链本身就能取，不需要再换票。
  PC.resolvePublicMediaUrl = async function (key) {
    const text = String(key || '');
    if (!text) return '';
    const resolved = PC.imageUrl(text);
    if (/^data:/i.test(resolved)) return resolved;
    if (/^https?:\/\//i.test(resolved)) return resolved;
    return ''; // 换不出可取的地址就不给，避免调用方拿着半截 key 去 fetch
  };

  /* ------------------------------ 文案：建单 + 等结果 ------------------------------ */
  // 服务端允许 8192 字节的文案提示词，但创建任务的信封只认 4096 字节：
  // 提示词一长就变成 413「请求过长」，用户却会看到一句莫名其妙的失败原因。
  // 这里按真实 body 收口，宁可少说两句，也不要整单提交不上去。
  function fitChatPrompt(text, requestId) {
    let prompt = clampBytes(text, CHAT_PROMPT_LIMIT);
    for (let guard = 0; guard < 12; guard += 1) {
      const body = { kind: 'chat', request_id: requestId, input: { prompt } };
      if (utf8Length(JSON.stringify(body)) <= CHAT_ENVELOPE_BUDGET) break;
      const size = utf8Length(prompt);
      if (size <= 120) break;
      prompt = clampBytes(prompt, Math.floor(size * 0.7));
    }
    return prompt;
  }

  // 上游偶发「结果不明」会把任务打成待核对，用户看到的是一整条搜推流程失败。
  // 文案是免费档（能力清单里 0 点/次）时，重发一次的代价只是多一次模型调用，
  // 不重复扣点、不往复核队列里塞东西，所以值得重试一次。收费档绝不重试：
  // 那等于替用户再花一次钱。
  const RETRYABLE_CHAT_FAILURES = ['RESULT_UNVERIFIED', 'GEN_FAIL', 'TIMEOUT', 'NETWORK', 'SERVER_ERROR'];
  // 一次文案任务最多等 90 秒（服务端自己的对话超时是 60 秒量级），
  // 免得一次抖动把整条流程吊足 5 分钟还等不到结果。
  const CHAT_WAIT_MS = 90_000;
  let chatFreeCache = null;
  let chatFreeAt = 0;

  async function chatIsFree() {
    if (chatFreeCache !== null && Date.now() - chatFreeAt < 60_000) return chatFreeCache;
    try {
      const caps = await request('/api/generation/capabilities', { feature: '文案' });
      const kinds = caps && caps.kinds && typeof caps.kinds === 'object' ? caps.kinds : {};
      const chat = kinds.chat && typeof kinds.chat === 'object' ? kinds.chat : null;
      chatFreeCache = !!chat && chat.enabled !== false && Number(chat.points) === 0;
    } catch {
      // 读不到能力清单就当作收费：宁可把失败报给用户，也不悄悄多发一次请求。
      chatFreeCache = false;
    }
    chatFreeAt = Date.now();
    return chatFreeCache;
  }

  async function runChatOnce(source, feature) {
    const requestId = 'chat-' + uuid();
    const fitted = fitChatPrompt(source, requestId);
    if (utf8Length(fitted) < utf8Length(source)) {
      note('文案提示词超过服务端信封上限，已收到 ' + utf8Length(fitted) + ' 字节');
    }
    const job = await postJob('chat', requestId, { prompt: fitted });
    const done = await awaitJob(job, feature, CHAT_WAIT_MS);
    const text = done.result && typeof done.result.text === 'string' ? done.result.text : '';
    if (!text.trim()) throw fail('EMPTY_RESULT', '服务端没有返回文案，请重试');
    return text;
  }

  async function runChat(prompt, feature) {
    const source = String(prompt || '');
    try {
      return await runChatOnce(source, feature);
    } catch (error) {
      const code = String((error && error.code) || '');
      if (!RETRYABLE_CHAT_FAILURES.includes(code) || !(await chatIsFree())) throw error;
      note('文案第一次没取回结果（' + code + '），免费档重发一次');
      return await runChatOnce(source, feature);
    }
  }

  async function awaitJob(job, feature, timeoutMs) {
    const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    let entry = job;
    let waited = 0;
    for (;;) {
      if (entry.state === 'succeeded') return entry;
      if (entry.state === 'review') throw fail('RESULT_UNVERIFIED', reviewMessage(entry.points));
      if (entry.state === 'failed') throw fail('GEN_FAIL', failureMessage(entry.error && entry.error.code));
      if (waited >= budget) {
        throw fail('TIMEOUT', feature + '等待超时，请稍后到个人中心查看点数');
      }
      const wait = Math.max(CHAT_POLL_MS, Number(entry.pollAfterMs) || 0);
      await sleep(wait);
      waited += wait;
      try {
        entry = await getJob(entry.id);
      } catch (error) {
        if (error?.code !== 'NETWORK' && error?.code !== 'SERVER_ERROR') throw error;
      }
    }
  }

  /* ------------------- 视频 / 白底 / 场景 / 上传 / 跟单文案 ------------------- */
  // 老平台每个功能各开一个接口；服务端模式下它们全部收敛成「建单 + 轮询」：
  // 界面拿到的还是任务号，点数照旧由服务端按张 / 按秒结算。

  async function toReferenceSource(value) {
    if (typeof value === 'string') return value;
    if (value instanceof Uint8Array) {
      return 'data:' + (sniffMime(value) || 'image/png') + ';base64,' + bytesToBase64(value);
    }
    if (value && typeof value.arrayBuffer === 'function') {
      const bytes = new Uint8Array(await value.arrayBuffer());
      const mime = sniffMime(bytes) || String(value.type || '');
      if (!mime) throw fail('REF_FORMAT', '主图格式不支持，只接受 PNG / JPEG / WebP');
      return 'data:' + mime + ';base64,' + bytesToBase64(bytes);
    }
    throw fail('REF_FORMAT', '主图数据无法识别，请重新选择商品主图');
  }

  // 一次建单可以带多个任务（买家秀一套 4 张就是 4 个任务），汇总口径与生图一致。
  async function startTask(kind, inputs, feature, total) {
    const jobs = [];
    for (let idx = 0; idx < inputs.length; idx += 1) {
      const requestId = kind + '-' + uuid();
      try {
        const job = await postJob(kind, requestId, inputs[idx]);
        jobs.push({
          idx, requestId, jobId: job.id, state: job.state, result: job.result,
          error: job.error, pollAfterMs: job.pollAfterMs, points: job.points
        });
      } catch (error) {
        if (!jobs.length) throw error;
        // 已经建了一部分：记一条失败占位，轮询时按「部分交付」如实汇报。
        jobs.push({ idx, requestId, jobId: '', state: 'failed', error: { code: error.code || 'SUBMIT_FAILED' }, pollAfterMs: 0 });
        break;
      }
    }
    const taskId = 'srv-' + uuid();
    const expected = Math.max(1, Number(total) || jobs.length || 1);
    const points = jobs.reduce((sum, job) => sum + (Number(job.points) || 0), 0);
    await remember(taskId, { kind, total: expected, createdAt: Date.now(), jobs });
    note(feature + '建单 ' + taskId + '：' + jobs.length + ' 个任务，共 ' + points + ' 点');
    return taskId;
  }

  // 参考图拿不到（链接失效、上传过期、网络抖动）可以退化成纯提示词；但「图太大」
  // 「格式不支持」是用户自己能改的，静默把照片丢掉等于让他花点数换来一张不相干的图，
  // 必须报出来而不是硬着头皮往下生成。
  const DEGRADABLE_REFERENCE_FAILURES = ['REF_FETCH', 'NETWORK', 'SERVER_ERROR', 'PARSE_ERROR', 'BAD_REQUEST'];

  async function referenceUploadId(key, feature) {
    // uploadMainImage 交回来的就是 upload_id：直接用，别当图片地址去抓。
    const raw = String(key || '');
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw)) return raw;
    const reference = resolveReference(key);
    if (!reference) return '';
    try {
      return await uploadReference(reference);
    } catch (error) {
      const code = String((error && error.code) || 'UPLOAD');
      if (!DEGRADABLE_REFERENCE_FAILURES.includes(code)) throw error;
      note((feature || '参考图') + '上传失败（' + code + '），改为纯提示词生成');
      return '';
    }
  }

  // 计价里有「按秒」这一档，时长必须是服务端认识的整数秒，否则宁可报错也不乱扣点。
  // 含 6 秒：插件历史默认值就是 6，改目录别把老设置变成报错。
  const VIDEO_DURATIONS = [5, 6, 10, 15];

  function pickVideoSeconds(raw) {
    const value = Math.round(Number(raw) || 0);
    if (!VIDEO_DURATIONS.includes(value)) {
      throw fail('VIDEO_CONFIG_UNAVAILABLE',
        '视频时长只能是 ' + VIDEO_DURATIONS.join(' / ') + ' 秒；请打开设置重新选择后保存');
    }
    return value;
  }

  PC.getVideoCatalog = async function () {
    const caps = await request('/api/generation/capabilities', { feature: '视频' });
    const video = caps && caps.kinds && caps.kinds.video;
    if (!video || video.enabled !== true) {
      return { engines: [], disabled: true, message: '后台还没有启用视频模型，请联系管理员' };
    }
    return {
      engines: [{
        key: 'server-video',
        name: '服务端视频',
        ratios: ['9:16', '16:9', '1:1'],
        durations: VIDEO_DURATIONS.slice(),
        resolutions: ['720p', '1080p'],
        erase_text: true,
        ai_action: true,
        points_per_second: Number(video.points) || 0,
        yuan_per_second: video.yuan
      }]
    };
  };

  // 服务端不限制时段，策略一律放开。
  PC.getVideoRuntimePolicy = async function () { return {}; };

  // 老平台把主图传到自己的图床换 key；这里传到账号服务，key 就是 upload_id。
  PC.uploadMainImage = async function (blob) {
    return uploadReference(await toReferenceSource(blob));
  };

  PC.videoGenerate = async function (mainImageKey, token, settings) {
    const s = settings && typeof settings === 'object' ? settings : {};
    const seconds = pickVideoSeconds(s.duration);
    const parts = [
      String(s.prompt || '').trim(),
      s.erase === true ? '画面里不要出现任何文字、水印、价签' : '',
      s.aiAction === false ? '镜头保持稳定，不要额外交代的动作' : '人物有自然的生活化动作与互动',
      await guardText()
    ];
    const input = {
      prompt: clampBytes(parts.filter(Boolean).join('。'), IMAGE_PROMPT_LIMIT),
      duration_seconds: seconds
    };
    const ratio = String(s.ratio || '').trim();
    input.aspect_ratio = ASPECT_RATIOS.includes(ratio) ? ratio : '9:16';
    const uploadId = await referenceUploadId(mainImageKey, '视频主图');
    if (uploadId) input.reference_upload_id = uploadId;
    return startTask('video', [input], '视频（' + seconds + ' 秒）', 1);
  };

  function whitebgPrompt(mode) {
    const channel = String(mode || 'channel') === 'channel';
    return [
      '把参考图里的商品原样抠出来，重新画成纯净白底商品图',
      channel ? '主图风格：商品居中、占画面约八成、纯白背景、光线均匀、边缘干净' : '平铺俯拍、纯白背景、无阴影拖尾',
      '只参考参考图里商品的款式、颜色、面料与图案，不要保留原图背景和人物',
      '画面里不要出现文字、水印、价签或任何多余道具'
    ].join('。') + '。';
  }

  PC.generateWhitebg = async function (inputKey, token, mode, itemId) {
    const uploadId = await referenceUploadId(inputKey, '白底图主图');
    if (!uploadId) throw fail('REF_FORMAT', '白底图必须带一张商品主图，请重新选择');
    const input = {
      prompt: clampBytes(whitebgPrompt(mode), IMAGE_PROMPT_LIMIT),
      aspect_ratio: '1:1',
      reference_upload_id: uploadId
    };
    return startTask('image', [input], '白底图', 1);
  };

  PC.generateSceneImage = async function (inputKey, token, itemId) {
    const uploadId = await referenceUploadId(inputKey, '场景图主图');
    const parts = [
      '把参考图里的商品放进一个真实、自然的电商使用场景里重新绘制',
      '保留商品的款式、颜色、面料与图案，商品主体清晰、比例正常',
      await guardText()
    ];
    const input = {
      prompt: clampBytes(parts.filter(Boolean).join('。'), IMAGE_PROMPT_LIMIT),
      aspect_ratio: '3:4'
    };
    if (uploadId) input.reference_upload_id = uploadId;
    return startTask('image', [input], '场景图', 1);
  };

  /* ------------------------------ 买家秀 ------------------------------ */
  // 一套买家秀 = 先出拍摄脚本，再按 2×2 出 4 张图；两段都走同一个生成链路。

  const SHOT_CELLS = ['左上', '右上', '左下', '右下'];

  PC.buyerShowScenePlan = async function (request, token) {
    const r = request && typeof request === 'object' ? request : {};
    const count = Math.max(1, Math.min(20, Math.floor(Number(r.count) || 1)));
    const hints = (Array.isArray(r.prompts) ? r.prompts : [])
      .map((x) => String(x || '').trim()).filter(Boolean);
    const prompt = [
      '你是电商买家秀拍摄策划。按下面的套数，各写一条买家秀拍摄脚本。',
      '每套一句话，20-40 个汉字，写清场景、光线、人物动作与画面氛围；不写价格、不写促销词、不写商品名。',
      '只输出 JSON：{"scenes":["脚本1","脚本2"]}',
      '套数：' + count,
      r.style ? '风格：' + String(r.style) : '',
      hints.length ? '参考方向：' + hints.join(' / ') : ''
    ].filter(Boolean).join('\n');
    const parsed = parseJsonObject(await runChat(prompt, '文案'));
    const scenes = parsed && Array.isArray(parsed.scenes)
      ? parsed.scenes.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (scenes.length !== count) {
      throw fail('EMPTY_RESULT', '没拿到 ' + count + ' 套买家秀脚本，请重试');
    }
    note('买家秀脚本完成：' + scenes.length + ' 套');
    return { scenes, product: null };
  };

  async function imageUnitPoints() {
    try {
      const caps = await request('/api/generation/capabilities', { feature: '生图' });
      const points = caps && caps.kinds && caps.kinds.image && caps.kinds.image.points;
      return Math.max(1, Number(points) || 0);
    } catch {
      return 1;
    }
  }

  PC.buyerShowGrid4 = async function (request, token) {
    const r = request && typeof request === 'object' ? request : {};
    const uploadId = await referenceUploadId(r.image_oss_key || r.reference_oss_key || '', '买家秀主图');
    const scene = r.scene || r.prompts || '';
    const cells = Array.isArray(scene)
      ? scene.map((x) => String(x || '').trim()).filter(Boolean)
      : (String(scene || '').trim() ? [String(scene).trim()] : []);
    const parts = [
      String(r.prompt || '').trim(),
      cells.length ? '拍摄脚本：' + cells.join('；') : '',
      '按 2×2 四格分别构图：左上、右上、左下、右下各一张，四张是同一件商品的不同角度与生活场景',
      r.product_features ? '商品卖点：' + String(r.product_features) : '',
      r.product_wearer === 'none' ? '画面里不要出现人物，只拍商品与场景' : '画面里有人穿着或使用这件商品',
      await guardText()
    ].filter(Boolean);
    const ratio = ASPECT_RATIOS.includes(String(r.aspect_ratio || '')) ? String(r.aspect_ratio) : '3:4';
    const inputs = SHOT_CELLS.map((cell) => {
      const input = {
        prompt: clampBytes(parts.join('。') + '。这一张只拍' + cell + '那一格。', IMAGE_PROMPT_LIMIT),
        aspect_ratio: ratio
      };
      if (uploadId) input.reference_upload_id = uploadId;
      return input;
    });
    const taskId = await startTask('image', inputs, '买家秀 4 格', 4);
    return { task_id: taskId, set_id: taskId, unit_points: await imageUnitPoints() };
  };

  // 素材中心「一键九宫格」：老接口一次要 9 张，这里等价于一次 9 张的生成组。
  PC.generateNineForProduct = async function (options) {
    const o = options && typeof options === 'object' ? options : {};
    let key = String(o.referenceOssKey || '');
    if (!key && o.mainImageBlob) key = await PC.uploadMainImage(o.mainImageBlob);
    const taskId = await PC.generate(
      key, o.token || '', String(o.extraPrompt || ''), '', 0, o.itemId || '', null,
      false, false, null, false, 0, '', { single: false }
    );
    if (typeof o.onSubmitted === 'function') {
      try { await o.onSubmitted(taskId); } catch {}
    }
    let seen = null;
    const imageKeys = await PC.pollResult(taskId, o.token || '', {
      sleep: o.sleep,
      intervalMs: o.intervalMs,
      timeoutMs: o.timeoutMs,
      onProgress: o.onProgress,
      onResult: (payload) => { seen = payload; }
    });
    return { ok: true, imageKeys, taskId, points: seen ? seen.points_charged : undefined };
  };

  // 素材中心 / 补发面板走的是 *ForProduct 这一组入口（background.js 直接调它们），
  // 之前没被接管：它们仍是 local_ai_patch 的直连实现，会先把商品主图传给老平台换 key
  // （/api/upload），再去老平台建任务 —— 在服务端模式下必然打不通，照片还白传一趟。
  // 这里用同一条「上传 → 建单 → 轮询」链路补齐，返回形状与老实现一致。
  PC.generateSceneForProduct = async function (options) {
    const o = options && typeof options === 'object' ? options : {};
    const token = o.token || '';
    let taskId = '';
    let points;
    try {
      const key = await PC.uploadMainImage(o.mainImageBlob);
      taskId = await PC.generateSceneImage(key, token, o.itemId || '');
      if (typeof o.onSubmitted === 'function') {
        try { await o.onSubmitted(taskId); } catch {}
      }
      const imageKeys = await PC.pollResult(taskId, token, {
        sleep: o.sleep,
        intervalMs: o.intervalMs,
        timeoutMs: o.timeoutMs,
        onProgress: o.onProgress,
        onResult: (payload) => { points = payload && payload.points_charged; }
      });
      return { ok: true, imageKeys, taskId, points };
    } catch (error) {
      return {
        ok: false,
        code: (error && error.code) || 'GEN_FAIL',
        taskId: taskId || undefined,
        error: (error && error.message) || '场景图生成失败'
      };
    }
  };

  PC.generateWhitebgForProduct = async function (options) {
    const o = options && typeof options === 'object' ? options : {};
    const token = o.token || '';
    let taskId = '';
    let seen = null;
    try {
      const key = await PC.uploadMainImage(o.mainImageBlob);
      taskId = await PC.generateWhitebg(key, token, o.mode || 'channel', o.itemId || '');
      if (typeof o.onSubmitted === 'function') {
        try { await o.onSubmitted(taskId); } catch {}
      }
      const imageKeys = await PC.pollResult(taskId, token, {
        sleep: o.sleep,
        intervalMs: o.intervalMs,
        timeoutMs: o.timeoutMs,
        onProgress: o.onProgress,
        onResult: (payload) => { seen = payload; }
      });
      return {
        ok: true,
        imageKeys,
        taskId,
        outputUrls: (seen && seen.output_urls) || {},
        points: seen ? seen.points_charged : undefined
      };
    } catch (error) {
      const code = (error && error.code) || 'GEN_FAIL';
      // 只有「提交之后拿不准结果」才算未确认；服务端明确说失败就是失败（点数已退）。
      const unconfirmed = taskId && (code === 'TIMEOUT' || code === 'NETWORK' || code === 'SERVER_ERROR');
      return {
        ok: false,
        code: unconfirmed ? 'WHITEBG_RESULT_UNCONFIRMED' : code,
        taskId: taskId || undefined,
        error: (error && error.message) || '白底图生成失败'
      };
    }
  };

  // 账号服务不收集这些上报（光合事件、经营看板心跳、素材日报、发布回传）。
  // 与其让它们 404 冒错误，不如在本地静默吞掉；界面本来就不渲染这些数据。
  const SILENT_REPORTS = {
    guangheEvent: () => ({ ok: true }),
    guangheToday: () => ({ ok: true, items: [], count: 0 }),
    dashboardBeat: () => ({ ok: true }),
    dashboardSummary: () => ({ ok: true }),
    soutuiReportDays: () => ({ ok: true, days: [], items: [] }),
    soutuiReportPush: () => ({ ok: true }),
    publishReport: () => ({ ok: true }),
    setPublishReport: () => ({ ok: true })
  };
  for (const [name, value] of Object.entries(SILENT_REPORTS)) {
    PC[name] = async function () { return value(); };
  }

  // 参考图上传走原平台图床，账号服务没有这个能力；界面已隐藏入口，这里只兜底。
  PC.uploadF88Reference = async function () {
    throw fail('FEATURE_OFF', '参考图上传暂未开放，请改用提示词模式');
  };

  // 跟单文案：老接口是 (token, kind, titles) → 一次给多条标题/卖点。
  PC.followOpsCopy = async function (token, kind, titles) {
    const list = Array.isArray(titles) ? titles.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 12) : [];
    if (!list.length) throw fail('COPY_FAIL', '没有可写文案的标题');
    const prompt = [
      '你是电商文案，按下面的要求给每个商品标题写一条卖点文案。',
      '要求：口语化、不夸大、不写价格与促销词，每条 30-60 个汉字。',
      '只输出 JSON：{"copies":[{"title":"原标题","body":"文案"}]}',
      '风格：' + String(kind || '通用') ,
      '标题：' + list.join(' / ')
    ].join('\n');
    const parsed = parseJsonObject(await runChat(prompt, '文案'));
    if (!parsed || !Array.isArray(parsed.copies)) {
      throw fail('COPY_FAIL', '服务端文案返回不是合法 JSON，请重试');
    }
    const copies = parsed.copies
      .map((item) => ({
        title: String((item && item.title) || '').trim(),
        body: String((item && item.body) || '').trim()
      }))
      .filter((item) => item.body)
      .slice(0, list.length);
    if (!copies.length) throw fail('COPY_FAIL', '服务端没有返回文案，请重试');
    note('跟单文案完成：' + copies.length + ' 条');
    return { copies, texts: copies.map((item) => item.body) };
  };

  // 补丁里的自检工具是直连上游的（会用到上游密钥），服务端模式下不保留。
  try {
    if (typeof globalThis.__localAiTest === 'function') {
      globalThis.__localAiTest = async function () {
        throw fail('LEGACY_DISABLED', '服务端模式下不再直连上游模型；自检请到个人中心查看生成记录');
      };
    }
  } catch {}
})();
