import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

/*
 * Server-only. The registry is empty by default. For KIND=CHAT, IMAGE or VIDEO:
 *   MODEL_<KIND>_PROTOCOL     chat: openai-chat
 *                             image: openai-images (recommended; the default
 *                             choice for image), openai-images-edit (same
 *                             OpenAI Images shape, but the picture is rewritten
 *                             from a caller-supplied reference photo) or
 *                             trusted-media-v1
 *                             video: trusted-media-v1
 *                             unset, empty or "disabled" means no adapter
 *   MODEL_<KIND>_URL          exact trusted HTTPS POST endpoint (no credentials,
 *                             query, fragment or redirects); chat e.g. /v1/chat/completions
 *   MODEL_IMAGE_EDIT_URL      optional, image kind only: the exact trusted HTTPS
 *                             POST endpoint that openai-images-edit targets
 *                             instead of MODEL_IMAGE_URL. Validated by the same
 *                             rules (HTTPS, no credentials, query, fragment,
 *                             backslash or whitespace) and ignored by every other
 *                             protocol.
 *   MODEL_<KIND>_API_KEY      private Bearer token for that endpoint
 *   MODEL_<KIND>_MODEL        server-chosen model ID
 *   MODEL_<KIND>_POINTS       integer 1–1000000 per generation
 *   MODEL_<KIND>_TIMEOUT_MS   optional integer 100–120000; defaults 30000/60000/120000
 *   MODEL_<KIND>_MAX_TOKENS   optional integer 16–32768; defaults 4096/1024/1024.
 *                             Chat needs headroom: a reasoning model spends the
 *                             whole allowance on its scratchpad and returns an
 *                             empty `content` with finish_reason=length, which is
 *                             indistinguishable from a broken gateway.
 * An explicitly enabled but malformed configuration fails at load time without
 * echoing its values. Loading never calls the network. Only operators may set
 * these variables; runtime input cannot select a network destination, model or key.
 * Tests inject a Fetch-compatible transport via loadModelProviders(env, {fetchImpl}).
 *
 * Inputs: chat {prompt}; image {prompt, aspect_ratio?, reference?}; video {prompt,
 * aspect_ratio?, duration_seconds?, reference?}. Prompts are plain text (nothing extracts or
 * fetches URLs from them). No attachments, tools, streaming, or caller parameters
 * outside this schema. Prompts are limited to 8192 UTF-8 bytes (chat) or 2048
 * (media); aspect_ratio is one of 1:1, 4:3, 3:4, 16:9, 9:16; duration_seconds
 * is an integer from 1 to 15. Call normalizeModelInput before reserving points.
 * run requires {id}: 1–128 ASCII letters/digits/underscore/hyphen, starting
 * with a letter/digit. JSON replies have a 64 KiB decoded-body limit.
 *
 * Image reference: image inputs accept an optional `reference` object
 * {mime_type, data}, where mime_type is one of image/png, image/jpeg, image/webp
 * and data is a Buffer, a Uint8Array (any byteOffset/length window) or a dense
 * Uint8Array-like (own `length` plus own 0…length-1 integer entries in 0–255) of
 * 1 byte to 6 MiB. The bytes are copied, so the caller's buffer is never aliased
 * or mutated. The protocol decides the requirement, because the pure normalizer
 * cannot know which endpoint is configured:
 *   - openai-images-edit REQUIRES a reference. Missing or malformed is a
 *     definitive MODEL_INPUT_INVALID (400, definitive:true).
 *   - openai-images REJECTS a reference with the same
 *     definitive 400. Neither protocol has an edit path, so a caller must never
 *     be able to silently drop the user's photo.
 * Callers that send no reference keep the previous contract exactly.
 *
 * Chat: standard non-streaming OpenAI-compatible Chat Completions, one text
 * reply, max_tokens=1024; HTTP 200 returns {text}. Treat it as untrusted plain
 * text, not HTML. A small allowlist of structured OpenAI pre-execution errors
 * (see confirmedChatRejection) is considered definitive, not arbitrary HTTP 4xx.
 *
 * openai-images speaks the OpenAI Images shape, so any OpenAI-compatible images
 * endpoint (OpenAI, 通义万相 compatible mode, 火山方舟, 智谱 CogView, …) works
 * without a bridge. POST MODEL_IMAGE_URL with Authorization: Bearer <API_KEY>
 * and JSON {model, prompt, n:1, size, response_format:"b64_json"}; `size` is
 * derived only from the normalized aspect_ratio (1:1=1024x1024, 4:3=1024x768,
 * 3:4=768x1024, 16:9=1280x720, 9:16=720x1280; 1024x1024 when absent) and is
 * never taken from caller input. HTTP 200 must be {data:[{b64_json}]} with
 * exactly one entry whose base64 payload round-trips exactly, decodes to at most
 * 8 MiB, and whose leading bytes identify PNG (89 50 4E 47 0D 0A 1A 0A), JPEG
 * (FF D8 FF) or WebP (RIFF….WEBP); the detected type wins, the upstream
 * declared type is ignored. The reply is
 *   {asset_id, mime_type}  — asset_id is a freshly generated opaque identifier
 *                            (crypto.randomUUID: never a URL, never the payload)
 *   data                   — the decoded bytes as a Buffer on a non-enumerable
 *                            own field, so callers can persist the asset while
 *                            JSON.stringify and reply bodies keep only
 *                            {asset_id, mime_type}
 * Inline base64 cannot fit the 64 KiB JSON envelope used elsewhere, so an
 * openai-images HTTP 200 reply is bounded instead by the base64 expansion of the
 * 8 MiB image allowance plus a 64 KiB envelope margin. Every other JSON reply —
 * all chat, all trusted-media-v1, and every non-200 openai-images reply — keeps
 * the 64 KiB limit. A {data:[{url}]} reply (URL only, or URL alongside b64_json)
 * is ambiguous: URLs are never dereferenced, so no payload is fetched. For
 * openai-images, HTTP 400/401/403/422/429 is definitive ONLY when the body is
 * {error:{…}} shaped (plain-object detail) and carries no `data` key; 5xx and
 * everything else stays ambiguous.
 *
 * openai-images-edit targets a /v1/images/edits endpoint of the same OpenAI
 * Images family, so the reply rewrites the caller's reference photo instead of
 * drawing from the prompt alone. It POSTs multipart/form-data assembled from the
 * platform FormData/Blob with the fields model, prompt, n=1,
 * response_format=b64_json and size (the same aspect-ratio mapping as
 * openai-images; never taken from caller input), plus `image` — a Blob carrying
 * the reference bytes, their declared mime type and the filename
 * reference.png / reference.jpg / reference.webp. This module never sets
 * Content-Type for that request: fetch derives multipart/form-data and its
 * boundary from the body. Authorization: Bearer, the deadline/abort,
 * redirect:"error", no-retry, no-polling and every response rule are identical
 * to openai-images — exactly one data[0].b64_json entry, exact base64
 * round-trip, at most 8 MiB decoded, PNG/JPEG/WebP magic, a fresh
 * crypto.randomUUID() asset id, bytes on the non-enumerable `data` field, a
 * url-bearing reply stays ambiguous, and the same narrow definitive-rejection
 * rule.
 *
 * trusted-media-v1 is an operator-owned bridge protocol, NOT an implementation
 * of any image/video vendor API. No real vendor is configured or inferred. POST
 * JSON {request_id, kind, model, input}, with Authorization: Bearer <API_KEY>,
 * X-Request-Id (correlation only), and application/json in both directions.
 * HTTP 200: {request_id, status:"completed", asset_id, mime_type}. Only opaque,
 * non-secret asset identifiers and allowed MIME types are returned. Asset delivery
 * and authorization are outside this module. Do not dereference prompt text or
 * interpret it as credentials. A bridge may internally poll a vendor job, but
 * must wait for completion within the request deadline; this adapter does not
 * poll, follow redirects, or retry its POST, and does not treat 202 as success.
 * HTTP 400/401/403/422/429 may return {request_id, status:"rejected",
 * execution:"not_started"} ONLY if no work was dispatched (not a downstream
 * failure or unknown acceptance). If uncertain, the bridge MUST NOT assert this.
 * Network/body/timeout failures and unrecognized replies are ambiguous;
 * error.definitive=true alone can authorize reversal of a point reservation.
 */

const protocols = Object.freeze({
  chat: Object.freeze(['openai-chat']),
  image: Object.freeze(['openai-images', 'openai-images-edit', 'openai-images-url', 'trusted-media-v1']),
  video: Object.freeze(['trusted-media-v1'])
});
const imagesProtocol = 'openai-images';
const imagesEditProtocol = 'openai-images-edit';
const imagesUrlProtocol = 'openai-images-url';
const defaultTimeout = { chat: 30_000, image: 60_000, video: 120_000 };
// 对话给 4096：推理型模型（o 系、deepseek-reasoner 这类）会把整份额度花在 reasoning
// 上，1024 时正文恒为空、finish_reason=length —— 上游 200 却等于没结果。
const defaultMaxTokens = { chat: 4_096, image: 1_024, video: 1_024 };
const inputFields = { chat: ['prompt'], image: ['prompt', 'aspect_ratio', 'reference'], video: ['prompt', 'aspect_ratio', 'duration_seconds', 'reference'] };
const promptLimit = { chat: 8_192, image: 2_048, video: 2_048 };
const aspects = new Set(['1:1', '4:3', '3:4', '16:9', '9:16']);
const mimeTypes = { image: new Set(['image/png', 'image/jpeg', 'image/webp']), video: new Set(['video/mp4', 'video/webm']) };
const referenceExtensions = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' });
const maxReferenceBytes = 6 * 1024 * 1024;
const imageSizes = Object.freeze({ '1:1': '1024x1024', '4:3': '1024x768', '3:4': '768x1024', '16:9': '1280x720', '9:16': '720x1280' });
const defaultImageSize = '1024x1024';
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const forbiddenControls = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/u;
const maxResponseBytes = 64 * 1024;
const maxImageBytes = 8 * 1024 * 1024;
// Base64 length of an 8 MiB payload; the envelope margin keeps the JSON and its
// data[0].b64_json keys inside the same bound.
const maxImageBase64Chars = Math.ceil(maxImageBytes / 3) * 4;
const maxImageResponseBytes = maxImageBase64Chars + maxResponseBytes;
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

function error(code, message, status, definitive = false) {
  return Object.assign(new Error(message), { code, status, definitive });
}
const invalidInput = () => error('MODEL_INPUT_INVALID', 'Invalid model input', 400, true);
// The reason is ours, never upstream text: it is the only way an operator can tell
// a slow gateway from a broken one in the log.
const uncertain = (reason) => error('MODEL_UPSTREAM_UNKNOWN',
  'Model provider outcome is unknown' + (reason ? ' (' + reason + ')' : ''), 502);
const timeoutError = () => error('MODEL_UPSTREAM_TIMEOUT', 'Model provider timed out', 504);
const rejected = () => error('MODEL_UPSTREAM_REJECTED', 'Model provider rejected the request', 502, true);
const plain = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

function normalizeText(text, limit) {
  if (typeof text !== 'string' || text.length > limit || Buffer.byteLength(text) > limit || forbiddenControls.test(text)) return null;
  return text.replace(/\r\n?/g, '\n').trim() || null;
}

// Copy reference bytes into a private Buffer of exactly the bytes this call saw.
// Typed arrays are honoured through their own byteOffset/byteLength window, and
// array-likes must be dense (own `length`, own 0…length-1, nothing else) so an
// accessor or a sparse object cannot smuggle in a different payload later.
function copyReferenceBytes(value) {
  let view = null;
  if (Buffer.isBuffer(value)) view = value;
  else if (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]') view = value;
  if (view !== null) {
    if (view.byteLength < 1 || view.byteLength > maxReferenceBytes) return null;
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return Buffer.from(copy.buffer);
  }
  if (!plain(value) || !Object.hasOwn(value, 'length')) return null;
  const length = value.length;
  if (!Number.isInteger(length) || length < 1 || length > maxReferenceBytes) return null;
  const entries = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(entries).length !== length + 1) return null;
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    const descriptor = entries[index];
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !Number.isInteger(descriptor.value) ||
        descriptor.value < 0 || descriptor.value > 255) return null;
    bytes[index] = descriptor.value;
  }
  return bytes;
}

function normalizeReference(value) {
  if (!plain(value)) return null;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(fields).length !== 2 || !Object.hasOwn(fields, 'mime_type') || !Object.hasOwn(fields, 'data') ||
      !Object.hasOwn(fields.mime_type, 'value') || !Object.hasOwn(fields.data, 'value')) return null;
  const mime = fields.mime_type.value;
  if (typeof mime !== 'string' || !mimeTypes.image.has(mime)) return null;
  const bytes = copyReferenceBytes(fields.data.value);
  return bytes === null ? null : { mime_type: mime, data: bytes };
}

export function normalizeModelInput(kind, input) {
  try {
    if (!Object.hasOwn(protocols, kind) || !plain(input)) throw invalidInput();
    // Inspect own data properties (no accessors or inherited parameters).
    const fields = Object.getOwnPropertyDescriptors(input);
    const keys = Reflect.ownKeys(fields);
    if (!Object.hasOwn(fields, 'prompt') || keys.some(key => !inputFields[kind].includes(key) || !Object.hasOwn(fields[key], 'value'))) throw invalidInput();
    const prompt = normalizeText(fields.prompt.value, promptLimit[kind]);
    if (prompt === null) throw invalidInput();
    const result = { prompt };
    if (Object.hasOwn(fields, 'aspect_ratio')) {
      const ratio = fields.aspect_ratio.value;
      if (!aspects.has(ratio)) throw invalidInput();
      result.aspect_ratio = ratio;
    }
    if (Object.hasOwn(fields, 'duration_seconds')) {
      const duration = fields.duration_seconds.value;
      if (!Number.isInteger(duration) || duration < 1 || duration > 15) throw invalidInput();
      result.duration_seconds = duration;
    }
    // Shape only: whether the configured protocol needs, forbids or ignores a
    // reference is decided by run, which is the only place that knows it.
    if (Object.hasOwn(fields, 'reference')) {
      const reference = normalizeReference(fields.reference.value);
      if (reference === null) throw invalidInput();
      result.reference = reference;
    }
    return result;
  } catch {
    throw invalidInput();
  }
}

function requireConfig(ok, name) {
  if (!ok) throw new Error(`Invalid model provider configuration: ${name}`);
}
function numberConfig(value, min, max, name) {
  requireConfig(typeof value === 'string' && /^\d{1,7}$/.test(value), name);
  const result = Number(value);
  requireConfig(result >= min && result <= max, name);
  return result;
}
function endpointConfig(value, name) {
  // Refuse URL parser leniency (whitespace/backslashes, empty query/fragment,
  // empty userinfo). Keep path and port operator-controlled.
  requireConfig(typeof value === 'string' && value.length <= 2048 && /^https?:\/\/[^/@]+(?:\/|$)/i.test(value) && !/[\s\x00-\x1f\x7f\\?#]/u.test(value), name);
  let url;
  try { url = new URL(value); } catch { requireConfig(false, name); }
  // Plain HTTP is allowed only for loopback, where the key never leaves the host.
  // That is how an operator points this server at a gateway on the same machine.
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  requireConfig((url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) &&
    url.hostname && !url.username && !url.password, name);
  return url.href;
}

function cancelBody(response) {
  // Best effort; a never-resolving cancellation must not extend a deadline.
  try { void response.body?.cancel().catch(() => {}); } catch {}
}
async function readJson(response, limit = maxResponseBytes) {
  const type = response.headers.get('content-type');
  const length = response.headers.get('content-length');
  if (type?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' ||
      (length !== null && (!/^\d{1,16}$/.test(length) || Number(length) > limit))) {
    cancelBody(response);
    throw uncertain();
  }
  const reader = response.body?.getReader();
  if (!reader) throw uncertain();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw uncertain();
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    void reader.cancel().catch(() => {});
    throw uncertain();
  } finally {
    reader.releaseLock();
  }
}

const rejectionStatuses = new Set([400, 401, 403, 422, 429]);
function confirmedChatRejection(status, result) {
  const detail = result?.error;
  if (!plain(result) || Object.hasOwn(result, 'choices') || !plain(detail)) return false;
  const { type, code } = detail;
  // In particular, a bare 429, a 5xx, or a generic 400 is not enough.
  if (status === 400 || status === 422) return type === 'invalid_request_error' &&
    ['context_length_exceeded', 'invalid_value', 'missing_required_parameter', 'unsupported_parameter'].includes(code);
  if (status === 401) return code === 'invalid_api_key' && (type === 'invalid_request_error' || type === 'authentication_error');
  if (status === 403) return code === 'insufficient_permissions' && (type === 'invalid_request_error' || type === 'permission_error');
  return status === 429 && ((type === 'insufficient_quota' && code === 'insufficient_quota') ||
    (type === 'rate_limit_error' && code === 'rate_limit_exceeded'));
}

// OpenAI-compatible images endpoints fail before generating work, so a
// structured error object with no image data means nothing was dispatched.
// A bare string, an array, a generic message, or any `data` key stays ambiguous.
function confirmedImagesRejection(result) {
  return plain(result) && !Object.hasOwn(result, 'data') && plain(result.error);
}

function imageMime(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// Buffer.from(…, 'base64') silently skips non-canonical input, so require a
// lossless round-trip plus the documented size and alphabet bounds.
function decodeImagePayload(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 ||
      value.length > maxImageBase64Chars || !base64Pattern.test(value)) return null;
  let bytes;
  try { bytes = Buffer.from(value, 'base64'); } catch { return null; }
  if (bytes.length === 0 || bytes.length > maxImageBytes || bytes.toString('base64') !== value) return null;
  return bytes;
}

function sizeFor(aspect) {
  return aspect !== undefined && Object.hasOwn(imageSizes, aspect) ? imageSizes[aspect] : defaultImageSize;
}

// multipart/form-data for /v1/images/edits. Content-Type is deliberately left
// off the request headers: fetch derives multipart/form-data plus its boundary
// from this body, and a hand-written value would corrupt the boundary.
function imagesEditForm(model, normalized) {
  const form = new FormData();
  form.set('model', model);
  form.set('prompt', normalized.prompt);
  form.set('n', '1');
  form.set('response_format', 'b64_json');
  form.set('size', sizeFor(normalized.aspect_ratio));
  const { mime_type: mime, data } = normalized.reference;
  form.set('image', new Blob([data], { type: mime }), `reference.${referenceExtensions[mime]}`);
  return form;
}

// Only ever dereferences a URL that the configured upstream returned in its own
// reply. HTTPS only, no redirects, hard byte cap, type sniffed from the bytes.
//
// The gateway hands result images back on a per-request CDN host, and one of those
// hosts is occasionally unreachable from this box (measured: 1 of 3 hosts refused the
// connection while the other two answered in ~1s). A single miss would otherwise park
// a paid job in review, so the download gets its own deadline and several retries.
// Each retry re-resolves, and the wildcard answers differ per lookup: a fresh edge
// is what turns a handshake failure into a normal download.
const imageFetchAttempts = 5;
const imageFetchTimeoutMs = 25_000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchImageBytes(source, fetchImpl, signal, attempts = imageFetchAttempts) {
  let target;
  try { target = new URL(source); } catch { throw uncertain('image-url'); }
  if (target.protocol !== 'https:' || target.username || target.password) throw uncertain('image-url');
  let reason = 'image-fetch';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const timeout = AbortSignal.timeout(imageFetchTimeoutMs);
    const attemptSignal = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeout]) : timeout;
    let response = null;
    try {
      response = await fetchImpl(target.href, {
        method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: attemptSignal
      });
    } catch (failure) {
      const syscall = failure?.cause?.code || failure?.code || '';
      reason = timeout.aborted || failure?.name === 'TimeoutError'
        ? 'image-timeout'
        : 'image-fetch' + (syscall ? '-' + String(syscall).replace(/[^A-Z0-9_]/g, '') : '');
    }
    if (response) {
      if (response.redirected || response.status !== 200) {
        cancelBody(response);
        reason = 'image-status-' + response.status;
      } else {
        const declared = response.headers.get('content-length');
        if (declared !== null && (!/^\d{1,16}$/.test(declared) || Number(declared) > maxImageBytes)) {
          cancelBody(response);
          reason = 'image-size';
        } else {
          let bytes = null;
          try { bytes = Buffer.from(await response.arrayBuffer()); } catch { reason = 'image-body'; }
          if (bytes && bytes.length > 0 && bytes.length <= maxImageBytes) return bytes;
          if (bytes) reason = 'image-size';
        }
      }
    }
    // Only a transient class is worth another try: a bad scheme, a redirect, a
    // 404 or an oversized body will answer the same way every time, and retrying
    // them would burn the job's whole budget before admitting the refusal.
    const transient = reason.startsWith('image-fetch') || reason === 'image-timeout' || /^image-status-5\d\d$/.test(reason);
    if (!transient || signal?.aborted) break;
    if (attempt < attempts) await pause(250 * attempt);
  }
  throw uncertain(reason);
}

async function normalizeImagesResult(result, urlReply) {
  if (!plain(result) || Object.hasOwn(result, 'error')) throw uncertain();
  const entries = result.data;
  if (!Array.isArray(entries) || entries.length !== 1 || !plain(entries[0])) throw uncertain();
  const entry = entries[0];
  let bytes = null;
  if (Object.hasOwn(entry, 'b64_json')) {
    // Inline payloads and URLs in one entry stay ambiguous: never guess.
    if (Object.hasOwn(entry, 'url')) throw uncertain();
    bytes = decodeImagePayload(entry.b64_json);
  } else if (urlReply && Object.hasOwn(entry, 'url')) {
    bytes = await fetchImageBytes(entry.url, urlReply.fetchImpl, urlReply.signal);
  } else {
    // openai-images / -edit still never dereference a URL.
    throw uncertain();
  }
  if (bytes === null) throw uncertain();
  const mime = imageMime(bytes);
  if (mime === null) throw uncertain();
  // `data` is a non-enumerable own field: JSON.stringify and object spreads keep
  // only the opaque {asset_id, mime_type} contract.
  return Object.defineProperty({ asset_id: randomUUID(), mime_type: mime }, 'data', { value: bytes });
}

function normalizeResult(kind, result, id, apiKey) {
  if (!plain(result) || Object.hasOwn(result, 'error')) throw uncertain();
  if (kind === 'chat') {
    const choices = result.choices;
    const choice = Array.isArray(choices) && choices.length === 1 && choices[0];
    const message = choice?.message;
    const text = normalizeText(message?.content, 16_384);
    if (!plain(message) || message.role !== 'assistant' || message.tool_calls != null || message.function_call != null ||
        message.refusal || !['stop', 'length'].includes(choice.finish_reason) || text === null || text.includes(apiKey)) throw uncertain();
    return { text };
  }
  const { request_id, status, asset_id, mime_type } = result;
  if (request_id !== id || status !== 'completed' || typeof asset_id !== 'string' || !idPattern.test(asset_id) ||
      asset_id.includes(apiKey) || !mimeTypes[kind].has(mime_type)) throw uncertain();
  return { asset_id, mime_type };
}

async function runProvider(kind, config, fetchImpl, input, context) {
  const normalized = normalizeModelInput(kind, input);
  let id;
  try {
    id = plain(context) && Object.getOwnPropertyDescriptor(context, 'id')?.value;
  } catch {
    throw invalidInput();
  }
  if (typeof id !== 'string' || !idPattern.test(id)) throw invalidInput();
  const { url, apiKey, model, timeoutMs, maxTokens } = config;
  const images = config.protocol === imagesProtocol;
  const edits = config.protocol === imagesEditProtocol;
  const imageUrl = config.protocol === imagesUrlProtocol;
  const hybridEdit = imageUrl && normalized.reference !== undefined;
  const useMultipart = edits || hybridEdit;
  // Only the configured protocol can say whether a reference photo is required
  // or forbidden; a caller must not be able to drop the user's photo silently.
  // Video is the exception: trusted-media-v1 is our own envelope, so a first
  // frame (image-to-video) rides along inside it.
  const videoFrame = kind === 'video' && !images && !edits && !imageUrl;
  if (edits ? normalized.reference === undefined : (!videoFrame && !imageUrl && normalized.reference !== undefined)) throw invalidInput();
  // A reference photo on the hybrid protocol needs the images/edits endpoint.
  // Without it the operator cannot edit, so the request is refused outright
  // rather than quietly dropping the user's photo.
  if (hybridEdit && typeof config.editUrl !== 'string') throw invalidInput();
  let headers = {
    'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${apiKey}`, 'X-Request-Id': id
  };
  let payload;
  if (kind === 'chat') {
    payload = JSON.stringify({ model, messages: [{ role: 'user', content: normalized.prompt }], max_tokens: maxTokens, stream: false, n: 1 });
  } else if (useMultipart) {
    headers = { Accept: 'application/json', Authorization: `Bearer ${apiKey}`, 'X-Request-Id': id };
    payload = imagesEditForm(model, normalized);
  } else if (images || imageUrl) {
    payload = JSON.stringify({ model, prompt: normalized.prompt, n: 1, size: sizeFor(normalized.aspect_ratio), response_format: 'b64_json' });
  } else {
    // trusted-media-v1 envelope. A video first frame travels as base64 so the
    // operator's endpoint can hand it straight to an image-to-video model.
    let media = normalized;
    if (videoFrame && normalized.reference) {
      const { mime_type: mime, data } = normalized.reference;
      media = { ...normalized, reference: { mime_type: mime, data_base64: data.toString('base64') } };
    }
    payload = JSON.stringify({ request_id: id, kind, model, input: media });
  }
  const inlineImages = images || edits || imageUrl;
  const target = edits || hybridEdit ? (config.editUrl ?? url) : url;
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(timeoutError());
      controller.abort();
    }, timeoutMs);
  });
  try {
    const execute = async () => {
      let response, result, status;
      try {
        response = await fetchImpl(target, {
          method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
          headers, body: payload
        });
        status = response.status;
        if (controller.signal.aborted || response.redirected || (status !== 200 && !rejectionStatuses.has(status))) {
          cancelBody(response);
          throw uncertain(controller.signal.aborted ? 'aborted' : 'status-' + status);
        }
        // Only a successful inline-image envelope may exceed the JSON body limit.
        result = await readJson(response, status === 200 && inlineImages ? maxImageResponseBytes : maxResponseBytes);
      } catch (failure) {
        // Never preserve raw fetch errors (including any claimed definitive flag),
        // upstream messages, or upstream failed response data. Only the class of
        // failure survives, as our own word.
        throw uncertain(failure?.name === 'AbortError' ? 'aborted' : failure?.name === 'SyntaxError' ? 'bad-json' : 'fetch');
      }
      if (status !== 200) {
        const confirmed = kind === 'chat' ? confirmedChatRejection(status, result) :
          inlineImages ? confirmedImagesRejection(result) :
            plain(result) && result.request_id === id && result.status === 'rejected' &&
            result.execution === 'not_started' && !Object.hasOwn(result, 'asset_id');
        throw confirmed ? rejected() : uncertain('status-' + status + '-unconfirmed');
      }
      return inlineImages
        ? normalizeImagesResult(result, imageUrl ? { fetchImpl, signal: controller.signal } : undefined)
        : normalizeResult(kind, result, id, apiKey);
    };
    return await Promise.race([execute(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function loadModelProviders(env = process.env, { fetchImpl = globalThis.fetch } = {}) {
  const registry = {};
  for (const [kind, allowed] of Object.entries(protocols)) {
    const prefix = `MODEL_${kind.toUpperCase()}_`;
    const protocol = env[prefix + 'PROTOCOL'];
    if (protocol === undefined || protocol === '' || protocol === 'disabled') continue;
    requireConfig(allowed.includes(protocol), prefix + 'PROTOCOL');
    const baseUrl = endpointConfig(env[prefix + 'URL'], prefix + 'URL');
    // Image-only override. Validated whenever it is set, so a typo fails closed
    // at load time instead of silently falling back to the generation endpoint.
    const editUrl = kind !== 'image' || env[prefix + 'EDIT_URL'] === undefined || env[prefix + 'EDIT_URL'] === ''
      ? undefined
      : endpointConfig(env[prefix + 'EDIT_URL'], prefix + 'EDIT_URL');
    const url = protocol === imagesEditProtocol ? (editUrl ?? baseUrl) : baseUrl;
    const apiKey = env[prefix + 'API_KEY'];
    requireConfig(typeof apiKey === 'string' && /^[A-Za-z0-9._~+/=\-]{1,1024}$/.test(apiKey), prefix + 'API_KEY');
    const model = env[prefix + 'MODEL'];
    requireConfig(typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model), prefix + 'MODEL');
    // 0 是合法的：表示这个能力免费（对话默认如此），不冻结也不扣点。
    const points = numberConfig(env[prefix + 'POINTS'], 0, 1_000_000, prefix + 'POINTS');
    const timeoutMs = numberConfig(env[prefix + 'TIMEOUT_MS'] ?? String(defaultTimeout[kind]), 100, 120_000, prefix + 'TIMEOUT_MS');
    const maxTokens = numberConfig(env[prefix + 'MAX_TOKENS'] ?? String(defaultMaxTokens[kind]), 16, 32_768, prefix + 'MAX_TOKENS');
    requireConfig(typeof fetchImpl === 'function', 'fetch transport');
    const config = { protocol, url, editUrl, apiKey, model, timeoutMs, maxTokens };
    // Refuse a silently degraded hybrid: an operator who enabled it without an
    // edit endpoint cannot serve any reference-photo request.
    if (protocol === imagesUrlProtocol && editUrl === undefined) {
      console.warn('[model-providers] MODEL_IMAGE_EDIT_URL 未配置：带参考图的任务会被拒绝');
    }
    registry[kind] = Object.freeze({ points, run: (input, context) => runProvider(kind, config, fetchImpl, input, context) });
  }
  return Object.freeze(registry);
}
