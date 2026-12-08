import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeModelInput } from './model-providers.mjs';
import { chargeFor, defaultVideoSeconds, toYuan, unitLabels } from './pricing.mjs';

/*
 * Server-side model execution with points.
 *
 * The plugin never holds a provider credential, and never picks a provider, a
 * model, a price or an upstream URL: every one of those comes from the private
 * administrator configuration. A client only names a capability kind and a
 * prompt, plus its own request id for idempotency.
 *
 * Charging follows the reservation rules in model-billing.mjs:
 *   reserve -> only the caller that created the job may dispatch it
 *   succeeded -> the held points become a charge
 *   failed (confirmed not executed) -> the hold is released
 *   review (outcome unknown) -> the hold is kept until an operator reconciles
 *
 * Dispatch is asynchronous because a video generation may legitimately run for
 * two minutes. POST returns at once with an opaque job id; the plugin polls.
 */

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const maxJsonBytes = 4096;
const assetTtlMs = 7 * 86400_000;
const uploadTtlMs = 3600_000;
const maxUploadBytes = 6 * 1024 * 1024;
// base64 inflates by 4/3; allow a small envelope margin on top.
const uploadBodyBytes = Math.ceil(maxUploadBytes / 3) * 4 + 64 * 1024;
const linkTtlMs = 3600_000;
const mimeExtensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

// Magic-byte sniffing, so a client cannot label an arbitrary payload as an image
// and have it forwarded to a paid provider.
function sniffImageMime(data) {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF'
      && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

// A reference photo is uploaded once and then referenced by id, so the job body
// stays small and a retried job does not resend the whole image.
function encodeBase64(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maxUploadBytes / 3) * 4 + 4) fail(400, '参考图数据无效');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) fail(400, '参考图数据无效');
  const data = Buffer.from(value, 'base64');
  if (data.byteLength === 0 || data.byteLength > maxUploadBytes) fail(413, '参考图超过 6MB');
  return data;
}

function loadSigningKey(file) {
  if (!file) return null;
  try {
    const existing = readFileSync(file);
    if (existing.length >= 32) return existing;
  } catch {}
  const key = randomBytes(32);
  try {
    const fd = openSync(file, 'wx', 0o600);
    try { writeSync(fd, key); } finally { closeSync(fd); }
    return key;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const raced = readFileSync(file);
    if (raced.length < 32) throw new Error('下载签名密钥文件无效');
    return raced;
  }
}

function body(req, res) {
  return (async () => {
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(415, '需要 JSON 请求');
    const parts = [];
    let size = 0;
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      size += part.byteLength;
      if (size > maxJsonBytes) { req.resume(); fail(413, '请求过长'); }
      parts.push(part);
    }
    let result;
    try { result = JSON.parse(Buffer.concat(parts)); } catch { fail(400, 'JSON 无效'); }
    if (result === null || typeof result !== 'object' || Array.isArray(result)) fail(400, 'JSON 无效');
    return result;
  })();
}

// A reference photo arrives as base64 inside JSON, so it needs a far larger
// envelope than every other endpoint. The limit is enforced while streaming, so
// an oversized body is rejected without being buffered.
export function readUploadBody(req) {
  return (async () => {
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(415, '需要 JSON 请求');
    const parts = [];
    let size = 0;
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      size += part.byteLength;
      if (size > uploadBodyBytes) { req.resume(); fail(413, '参考图超过 6MB'); }
      parts.push(part);
    }
    let result;
    try { result = JSON.parse(Buffer.concat(parts)); } catch { fail(400, 'JSON 无效'); }
    if (result === null || typeof result !== 'object' || Array.isArray(result)) fail(400, 'JSON 无效');
    return result;
  })();
}

export function openGeneration({ db, billing, assetsDir, signingKeyFile, log = console }) {
  mkdirSync(assetsDir, { recursive: true, mode: 0o700 });
  const uploadsDir = join(assetsDir, 'uploads');
  mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
  // Download links are bearer capabilities: the plugin's page contexts have no
  // way to send the session cookie, and must never be handed one. Each link
  // names exactly one asset, expires, and is unforgeable without this key.
  const signingKey = loadSigningKey(signingKeyFile);
  db.exec(`
    CREATE TABLE IF NOT EXISTS generation_dispatch (
      job_id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      started INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS generation_assets (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      created INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS generation_uploads (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      created INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS generation_assets_owner ON generation_assets(user_id, created DESC);
  `);
  const insertDispatch = db.prepare('INSERT INTO generation_dispatch(job_id,user_id,started) VALUES(?,?,?)');
  const hasDispatch = db.prepare('SELECT 1 FROM generation_dispatch WHERE job_id=?');
  const insertAsset = db.prepare('INSERT INTO generation_assets(id,user_id,job_id,mime_type,bytes,created) VALUES(?,?,?,?,?,?)');
  const readAsset = db.prepare('SELECT id,mime_type,bytes FROM generation_assets WHERE user_id=? AND id=? AND created>?');
  const readAssetAny = db.prepare('SELECT id,mime_type,bytes FROM generation_assets WHERE id=? AND created>?');
  const listRunning = db.prepare("SELECT id,user_id,request_id,kind,points,state,created,updated FROM model_jobs WHERE state='running'");
  const listAssets = db.prepare('SELECT id,created FROM generation_assets');
  const deleteStaleAsset = db.prepare('DELETE FROM generation_assets WHERE id=?');
  const insertUpload = db.prepare('INSERT INTO generation_uploads(id,user_id,mime_type,bytes,created) VALUES(?,?,?,?,?)');
  const readUploadRow = db.prepare('SELECT id,mime_type,bytes FROM generation_uploads WHERE user_id=? AND id=? AND created>?');
  const listUploads = db.prepare('SELECT id,created FROM generation_uploads');
  const deleteStaleUpload = db.prepare('DELETE FROM generation_uploads WHERE id=?');

  // Set by the caller (server.mjs) from the private administrator configuration.
  let registry = Object.freeze({});
  const inFlight = new Map();

  function fingerprint(kind, input) {
    return createHash('sha256').update(JSON.stringify({ kind, input })).digest('hex');
  }

  // A signed link names the asset only; the row is still checked for expiry.
  function readAssetFile(id) {
    const row = readAssetAny.get(id, Date.now() - assetTtlMs);
    if (!row) return undefined;
    try { return { mime_type: row.mime_type, data: readFileSync(join(assetsDir, row.id + '.bin')) }; }
    catch { return undefined; }
  }

  function saveAsset(user, jobId, data, mimeType) {
    const id = randomUUID();
    writeFileSync(join(assetsDir, id + '.bin'), data, { mode: 0o600, flag: 'wx' });
    insertAsset.run(id, user, jobId, mimeType, data.byteLength, Date.now());
    return id;
  }

  // The client never sends image bytes inside a job: it uploads once and then
  // names the upload. The bytes are re-read here, bound to the same owner.
  async function attachReference(user, input) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return input;
    if (!('reference_upload_id' in input)) return input;
    const { reference_upload_id, ...rest } = input;
    const upload = readUpload(user, reference_upload_id);
    if (!upload) fail(400, '参考图已过期，请重新上传');
    return { ...rest, reference: upload };
  }

  function finish(job, state, patch) {
    try { return billing.settle(job.id, { state, ...patch }); }
    catch (error) {
      // Settlement must never be silently lost; the reservation stays held and
      // an operator resolves it from the review queue.
      log.error('[generation] settle failed', job.id, error?.message);
      return undefined;
    }
  }

  // 对话这一路的上游偶尔会「没有任何确定性结论地」失败（超时/网关抽风/被中断）。
  // 图任务重试会有重复提交风险，对话是纯文本、天然幂等，所以只给 chat 重试。
  // 默认最多 3 次、退避 600ms 递增；测试里用 MODEL_CHAT_RETRY_DELAY_MS=0 关掉等待。
  const chatAttempts = 3;
  const chatRetryDelayMs = Number.isFinite(Number(process.env.MODEL_CHAT_RETRY_DELAY_MS))
    ? Math.max(0, Number(process.env.MODEL_CHAT_RETRY_DELAY_MS))
    : 600;

  async function runProviderWithRetry(job, provider, input) {
    const attempts = job.kind === 'chat' ? chatAttempts : 1;
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await provider.run(input, { id: job.id });
      } catch (error) {
        lastError = error;
        const definitive = error?.definitive === true;
        if (definitive || attempt === attempts) throw error;
        const detail = typeof error?.message === 'string' ? error.message.slice(0, 60) : '';
        log.warn('[generation] chat 上游瞬时失败，重试', attempt + '/' + (attempts - 1),
          typeof error?.code === 'string' ? error.code : '', detail);
        if (chatRetryDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, chatRetryDelayMs * attempt));
        }
      }
    }
    throw lastError;
  }

  async function dispatch(job, provider, input) {
    try {
      const output = await runProviderWithRetry(job, provider, input);
      // Inline image protocols hand back bytes; bridge protocols hand back an
      // opaque id whose bytes stay behind the operator's bridge.
      const result = job.kind === 'chat'
        ? { text: output.text }
        : output.data instanceof Uint8Array
          ? { asset_id: saveAsset(job.user_id, job.id, output.data, output.mime_type), mime_type: output.mime_type }
          : { asset_id: output.asset_id, mime_type: output.mime_type };
      return finish(job, 'succeeded', { result });
    } catch (error) {
      const definitive = error?.definitive === true;
      const code = typeof error?.code === 'string' && /^MODEL_[A-Z_]{1,48}$/.test(error.code) ? error.code : 'MODEL_UPSTREAM_UNKNOWN';
      // Code plus our own short message: never the upstream body, the prompt or the key.
      // The message is what our adapters raise ("图片返回无法解析" / "上游超时"), which is
      // the only thing that distinguishes a slow gateway from a bad one.
      const detail = typeof error?.message === 'string' ? error.message.slice(0, 80) : '';
      log.warn('[generation] dispatch failed', job.kind, job.id, code, definitive ? 'definitive' : 'unknown', detail);
      return finish(job, definitive ? 'failed' : 'review', { error: { code, definitive, retryable: false } });
    } finally {
      inFlight.delete(job.id);
    }
  }

  function run(job, provider, input) {
    inFlight.set(job.id, dispatch(job, provider, input));
  }

  function signAsset(assetId) {
    if (!signingKey) return null;
    const expires = Date.now() + linkTtlMs;
    const mac = createHmac('sha256', signingKey).update(assetId + '.' + expires).digest('base64url');
    return `${expires}.${mac}`;
  }

  function verifyLink(assetId, token) {
    if (!signingKey || typeof token !== 'string' || token.length > 200) return false;
    const [expires, mac] = token.split('.');
    if (!/^\d{1,16}$/.test(expires || '') || !/^[A-Za-z0-9_-]{43}$/.test(mac || '')) return false;
    if (Number(expires) < Date.now()) return false;
    const expected = createHmac('sha256', signingKey).update(assetId + '.' + expires).digest();
    let given;
    try { given = Buffer.from(mac, 'base64url'); } catch { return false; }
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  function viewJob(job) {
    if (!job) return undefined;
    const result = job.state === 'succeeded' ? { ...job.result } : null;
    // The plugin's page contexts cannot present the session cookie, so a
    // succeeded media job carries a short-lived capability path it can fetch
    // without any credential. Re-polling refreshes it.
    if (result && result.asset_id) {
      const token = signAsset(result.asset_id);
      if (token) result.url = `/api/generation/assets/${result.asset_id}?t=${token}`;
    }
    return {
      id: job.id, kind: job.kind, points: job.points, state: job.state,
      created: job.created, updated: job.updated,
      result,
      error: job.state === 'failed' || job.state === 'review' ? job.error : null,
      pollAfterMs: job.state === 'running' ? 1200 : 0,
    };
  }

  // A reference photo, stored against its owner and referenced by id so a job
  // body stays small and a retried job does not resend the image.
  function readUpload(user, id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return undefined;
    const row = readUploadRow.get(user, id, Date.now() - uploadTtlMs);
    if (!row) return undefined;
    try { return { mime_type: row.mime_type, data: readFileSync(join(uploadsDir, row.id + '.bin')) }; }
    catch { return undefined; }
  }

  return {
    // Called once at boot and whenever an administrator saves provider settings.
    setRegistry(next) {
      registry = next;
      return registry;
    },
    capabilities() {
      const result = {};
      for (const kind of ['chat', 'image', 'video']) {
        const entry = registry[kind];
        // points is the price of ONE unit: 一次 / 一张 / 一秒.
        if (entry) result[kind] = { enabled: true, points: entry.points, unit: unitLabels[kind], yuan: toYuan(entry.points) };
        else result[kind] = { enabled: false, points: null, unit: unitLabels[kind], yuan: null };
      }
      return result;
    },
    async create(user, input) {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求无效');
      const keys = Object.keys(input).sort().join(',');
      if (keys !== 'input,kind,request_id') fail(400, '请求无效');
      const { kind, request_id } = input;
      if (typeof request_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(request_id)) fail(400, '请求编号无效');
      const provider = registry[kind];
      if (!provider) fail(503, '该能力尚未在服务端启用');
      const normalized = normalizeModelInput(kind, await attachReference(user, input.input));
      // A video without a length is charged and rendered at the default length,
      // so the price the user saw is the price they pay.
      if (kind === 'video' && normalized.duration_seconds === undefined) normalized.duration_seconds = defaultVideoSeconds;
      const held = billing.reserve(user, {
        request_id, kind, points: chargeFor(kind, provider.points, normalized), fingerprint: fingerprint(kind, normalized),
      });
      // A replay must never dispatch a second time, and a crash must not strand
      // a hold that cannot be told apart from an unknown outcome.
      if (held.created && !hasDispatch.get(held.job.id)) {
        insertDispatch.run(held.job.id, user, Date.now());
        run(held.job, provider, normalized);
      }
      return { created: held.created, job: viewJob(billing.get(user, held.job.id)) };
    },
    get: (user, id) => viewJob(billing.get(user, id)),
    // Operator queue for outcomes the server cannot decide on its own. These are
    // never settled automatically: an unknown outcome must stay visible.
    listByState(state, limit = 50) {
      if (!['running', 'succeeded', 'failed', 'review'].includes(state)) fail(400, '状态无效');
      const rows = db.prepare(`SELECT id,user_id,kind,points,state,created,updated FROM model_jobs
        WHERE state=? ORDER BY created DESC LIMIT ?`).all(state, Math.min(Math.max(limit, 1), 100));
      return rows.map(row => ({ ...row }));
    },
    resolve(id, outcome) {
      if (outcome !== 'charged' && outcome !== 'refunded') fail(400, '请选择处理结果');
      const job = billing.getById(id);
      if (!job) fail(404, '任务不存在');
      if (job.state !== 'review') fail(409, '该任务不需要人工核对');
      return viewJob(outcome === 'charged'
        ? billing.settle(id, { state: 'succeeded' })
        : billing.settle(id, { state: 'failed', error: { code: 'MODEL_OPERATOR_REFUND', definitive: true, retryable: false } }));
    },
    // Reference photos for image jobs. One upload can back several jobs and is
    // discarded an hour after it arrives.
    upload(user, input) {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) fail(400, '请求无效');
      const keys = Object.keys(input).sort().join(',');
      if (keys !== 'data_base64,mime_type') fail(400, '请求无效');
      const data = encodeBase64(input.data_base64);
      const sniffed = sniffImageMime(data);
      if (!sniffed) fail(415, '只支持 PNG / JPEG / WebP 图片');
      if (input.mime_type !== sniffed) fail(415, '图片格式与声明不一致');
      const id = randomUUID();
      writeFileSync(join(uploadsDir, id + '.bin'), data, { mode: 0o600, flag: 'wx' });
      insertUpload.run(id, user, sniffed, data.byteLength, Date.now());
      return { upload_id: id, mime_type: sniffed, expires_in: Math.floor(uploadTtlMs / 1000) };
    },
    asset(user, id, token) {
      if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return undefined;
      // A signed link is a capability for this one asset; otherwise the caller
      // must be signed in as its owner.
      if (token !== undefined) return verifyLink(id, token) ? readAssetFile(id) : undefined;
      if (!user) return undefined;
      const row = readAsset.get(user, id, Date.now() - assetTtlMs);
      if (!row) return undefined;
      try { return { mime_type: row.mime_type, data: readFileSync(join(assetsDir, row.id + '.bin')) }; }
      catch { return undefined; }
    },
    // Boot reconciliation. A job with no dispatch row was never sent, so its
    // hold can be released. One with a dispatch row has an unknown outcome and
    // is parked for an operator instead of being retried or refunded.
    reconcile() {
      for (const job of listRunning.all()) {
        finish(job, hasDispatch.get(job.id) ? 'review' : 'failed',
          { error: { code: hasDispatch.get(job.id) ? 'MODEL_UPSTREAM_UNKNOWN' : 'MODEL_NOT_DISPATCHED', definitive: !hasDispatch.get(job.id), retryable: false } });
      }
    },
    // Generation media is transient. The job row and its charge stay for the
    // audit trail; only the image bytes are dropped.
    purgeExpired() {
      const cutoff = Date.now() - assetTtlMs;
      for (const row of listAssets.all()) {
        if (row.created > cutoff) continue;
        try { unlinkSync(join(assetsDir, row.id + '.bin')); } catch {}
        deleteStaleAsset.run(row.id);
      }
      const uploadCutoff = Date.now() - uploadTtlMs;
      for (const row of listUploads.all()) {
        if (row.created > uploadCutoff) continue;
        try { unlinkSync(join(uploadsDir, row.id + '.bin')); } catch {}
        deleteStaleUpload.run(row.id);
      }
    },
    pendingCount: () => inFlight.size,
  };
}
