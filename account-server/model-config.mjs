import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { loadModelProviders } from './model-providers.mjs';

/*
 * Server-only admin configuration for the chat/image/video model providers.
 * Replaces "operator types MODEL_* variables" with "admin edits them on a
 * private page"; the runtime contract (loadModelProviders) is unchanged.
 *
 *   openModelConfig(db, { keyFile, fetchImpl })
 *     .list()         -> [{ kind, enabled, protocol, url, model, points,
 *                           timeout_ms, has_key, updated }] for chat,image,video
 *     .save(kind,input) -> the same per-kind view, validated and upserted
 *     .registry()     -> loadModelProviders(env, {fetchImpl}) result (frozen)
 *     .capabilities() -> { [kind]: { enabled, points } } for usable kinds only
 *
 * Storage. One row per kind in table model_config. Plaintext keys are NEVER
 * stored, returned, logged, or placed in an error: the API key is sealed with
 * AES-256-GCM under a random 32-byte master key kept OUTSIDE the database in
 * `keyFile` (created on demand, mode 0600, atomic O_CREAT|O_EXCL). A database
 * row, a database backup, or `list()` therefore never reveals a key. AAD binds
 * each ciphertext to its kind, so copying a row to another kind fails closed.
 *
 * Fail closed. If the key file is missing, unreadable, not a regular file, or
 * does not hold that row's key, that kind is treated as disabled: list() reports
 * enabled:false / has_key:false, capabilities() omits it, registry() omits it.
 * Decryption errors never escape list(), capabilities(), or registry().
 *
 * Validation (save() rejects with Error.status = 400 whose message names the
 * offending FIELD and never its VALUE):
 *   kind      chat | image | video
 *   enabled   boolean (default: keep current, false for a new row)
 *   protocol  one of the provider module's accepted values for that kind, which
 *             it (not this file) decides: chat=openai-chat, image=openai-images
 *             (default) | trusted-media-v1, video=trusted-media-v1
 *   url       https://, no credentials/query/fragment, <= 2048 chars
 *             (plain http only for loopback, or for any host when the caller
 *              opened it with { allowInsecureUrl: true })
 *   model     /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
 *   points    integer 1..1000000
 *   timeout_ms integer 100..120000 (absent -> provider module default)
 *   max_tokens integer 16..32768 (absent -> provider module default)
 *   api_key   /^[A-Za-z0-9._~+/=\-]{1,1024}$/  (write-only: set or replace)
 *   clear_key boolean; true removes the stored key
 * Omitted fields keep their stored value (api_key/clear_key omitted = keep the
 * key untouched). enabled:true requires url, model, points and a usable key.
 *
 * The caller owns the DatabaseSync (busy timeout, foreign keys) and all HTTP
 * routing plus authorization; this module assumes it is only reachable by an
 * authenticated admin and never writes its own audit log of key material.
 */

const kinds = Object.freeze(['chat', 'image', 'video']);
// Only the default for a fresh row, and only when the admin omits the field.
// Which protocols each kind actually accepts is decided by model-providers.mjs
// itself (acceptsProtocol), so that module stays the single source of truth.
const defaultProtocol = Object.freeze({ chat: 'openai-chat', image: 'openai-images', video: 'trusted-media-v1' });
const inputNames = new Set(['enabled', 'protocol', 'url', 'edit_url', 'model', 'points', 'timeout_ms', 'max_tokens', 'api_key', 'clear_key']);
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const apiKeyPattern = /^[A-Za-z0-9._~+/=\-]{1,1024}$/;
const masterKeyPattern = /^[A-Za-z0-9+/]{43}=$/;
const urlLimit = 2048;
const sealedLimit = 4096;
const keyBytes = 32;
const ivBytes = 12;
const tagBytes = 16;
const aadPrefix = 'model-config/v1/';

const fail = field => { throw Object.assign(new Error(`模型配置无效：${field}`), { status: 400 }); };

// Console-safe field label: only short identifier-like names are echoed, so an
// arbitrary 10 KiB (or Symbol) key cannot be reflected back to the caller.
function label(name) {
  return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ? name : '未知字段';
}

function inputFields(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) fail('input');
  // Own data properties only: no inherited values, no accessors.
  const descriptors = Object.getOwnPropertyDescriptors(input);
  for (const name of Reflect.ownKeys(descriptors)) {
    if (!inputNames.has(name) || !Object.hasOwn(descriptors[name], 'value')) fail(label(name));
  }
  return name => Object.hasOwn(descriptors, name) ? descriptors[name].value : undefined;
}

const booleanValue = (value, field) => {
  if (typeof value !== 'boolean') fail(field);
  return value;
};
const integerValue = (value, min, max, field) => {
  if (!Number.isInteger(value) || value < min || value > max) fail(field);
  return value;
};

function urlValue(value, allowInsecure) {
  // Refuse URL-parser leniency (whitespace, backslashes, empty query/fragment,
  // empty userinfo) so the stored endpoint is exactly what the admin typed.
  if (typeof value !== 'string' || value.length > urlLimit || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(value) ||
      /[\s\x00-\x1f\x7f\\?#]/u.test(value)) fail('url');
  let url;
  try { url = new URL(value); } catch { fail('url'); }
  // Plain HTTP is allowed only for loopback, where the key never leaves the host —
  // unless the operator explicitly opted in (ALLOW_INSECURE_MODEL_URL=1), which is
  // the case for a gateway that only speaks HTTP on another box.
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && (loopback || allowInsecure === true))) ||
      !url.hostname || url.username || url.password || url.search || url.hash) fail('url');
  return url.href;
}

const modelValue = value => {
  if (typeof value !== 'string' || !modelPattern.test(value)) fail('model');
  return value;
};
const apiKeyValue = value => {
  if (typeof value !== 'string' || !apiKeyPattern.test(value)) fail('api_key');
  return value;
};

// Whether loadModelProviders would accept `protocol` for `kind`. Asked rather
// than duplicated: the provider module owns the allowlist (image accepts both
// openai-images and trusted-media-v1 and may gain more), and it throws a message
// naming only the variable it refused. A valid protocol means the probe gets
// past that check, so any later complaint about a dummy value still counts as
// accepted. "-" is never a valid protocol: that is what enabled:false means.
const probeFetch = () => { throw new Error('model-config protocol probe'); };
const protocolVerdicts = new Map();
function acceptsProtocol(kind, protocol) {
  if (typeof protocol !== 'string' || protocol.length === 0 || protocol.length > 64 || protocol === 'disabled') return false;
  const memo = `${kind}:${protocol}`;
  const known = protocolVerdicts.get(memo);
  if (known !== undefined) return known;
  const prefix = `MODEL_${kind.toUpperCase()}_`;
  let accepted;
  try {
    loadModelProviders({
      [`${prefix}PROTOCOL`]: protocol,
      [`${prefix}URL`]: 'https://model-config-probe.invalid/',
      // 探针也要带上改图端点，否则 openai-images-url 这类「没配 edit 就告警」的
      // 协议会让每次启动都打一条假的未配置警告。
      [`${prefix}EDIT_URL`]: 'https://model-config-probe.invalid/v1/images/edits',
      [`${prefix}API_KEY`]: 'probe',
      [`${prefix}MODEL`]: 'probe',
      [`${prefix}POINTS`]: '1',
      [`${prefix}TIMEOUT_MS`]: '1000',
    }, { fetchImpl: probeFetch });
    accepted = true;
  } catch (error) {
    accepted = !String(error?.message ?? '').includes('PROTOCOL');
  }
  if (protocolVerdicts.size < 64) protocolVerdicts.set(memo, accepted);
  return accepted;
}

function seal(masterKey, kind, plaintext) {
  const iv = randomBytes(ivBytes);
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
  cipher.setAAD(Buffer.from(aadPrefix + kind, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

// Returns the plaintext key, or null for anything unexpected (bad base64, other
// key, other kind, truncated, tampered). Never throws, never logs.
function unseal(masterKey, kind, sealed) {
  if (typeof sealed !== 'string' || sealed.length === 0 || sealed.length > sealedLimit) return null;
  const raw = Buffer.from(sealed, 'base64');
  if (raw.length <= ivBytes + tagBytes) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', masterKey, raw.subarray(0, ivBytes));
    decipher.setAAD(Buffer.from(aadPrefix + kind, 'utf8'));
    decipher.setAuthTag(raw.subarray(ivBytes, ivBytes + tagBytes));
    const text = Buffer.concat([decipher.update(raw.subarray(ivBytes + tagBytes)), decipher.final()]).toString('utf8');
    return apiKeyPattern.test(text) ? text : null;
  } catch {
    return null;
  }
}

// Master key material lives beside (never inside) the database. Reads are
// verified to be a regular file; creation is atomic and owner-only.
function openKeyRing(keyFile) {
  if (typeof keyFile !== 'string' || keyFile.trim().length === 0 || keyFile.length > 4096) {
    throw new TypeError('模型配置：需要密钥文件路径 keyFile');
  }
  let cached = null;

  function decode(text) {
    const value = text.trim();
    if (!masterKeyPattern.test(value)) throw new Error('模型配置：密钥文件格式无效（需要 32 字节 base64）');
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length !== keyBytes) throw new Error('模型配置：密钥文件格式无效（需要 32 字节 base64）');
    return bytes;
  }

  function read() {
    let stats;
    try { stats = lstatSync(keyFile); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    if (!stats.isFile()) throw new Error('模型配置：密钥文件不是普通文件');
    const fd = openSync(keyFile, 'r');
    try {
      if (!fstatSync(fd).isFile()) throw new Error('模型配置：密钥文件不是普通文件');
      // Never mutate contents here; only tighten a group/world-readable file.
      if (process.platform !== 'win32' && (stats.mode & 0o077) !== 0) chmodSync(keyFile, 0o600);
      return decode(readFileSync(fd, 'utf8'));
    } finally {
      closeSync(fd);
    }
  }

  function create() {
    // 'wx' = O_CREAT|O_EXCL: exactly one concurrent starter wins, the loser
    // falls through to reading the winner's key.
    let fd;
    try { fd = openSync(keyFile, 'wx', 0o600); } catch (error) {
      if (error.code === 'EEXIST') return;
      throw new Error(`模型配置：无法创建密钥文件 (${error.code})`);
    }
    try { writeFileSync(fd, `${randomBytes(keyBytes).toString('base64')}\n`); } finally { closeSync(fd); }
  }

  // createIfMissing is only ever true on the encrypt path, so merely reading
  // configuration (list/capabilities/registry) can never mint a new key that
  // would silently make existing ciphertext undecryptable.
  return function masterKey(createIfMissing) {
    if (cached) return cached;
    let key = read();
    if (key === null && createIfMissing) {
      create();
      key = read();
      if (key === null) throw new Error('模型配置：密钥文件不可读');
    }
    if (key !== null) cached = key;
    return key;
  };
}

export function openModelConfig(db, { keyFile, fetchImpl, allowInsecureUrl = false } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('模型配置：需要数据库连接');
  }
  const allowInsecure = allowInsecureUrl === true;
  const masterKey = openKeyRing(keyFile);
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_config (
      kind TEXT PRIMARY KEY NOT NULL CHECK(kind IN ('chat','image','video')),
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      protocol TEXT NOT NULL,
      url TEXT,
      edit_url TEXT,
      model TEXT,
      points INTEGER CHECK(points IS NULL OR (points BETWEEN 0 AND 1000000)),
      timeout_ms INTEGER CHECK(timeout_ms IS NULL OR (timeout_ms BETWEEN 100 AND 120000)),
      max_tokens INTEGER CHECK(max_tokens IS NULL OR (max_tokens BETWEEN 16 AND 32768)),
      key_sealed TEXT,
      updated INTEGER NOT NULL
    ) STRICT;
  `);
  // Databases created before edit_url existed are upgraded in place; the
  // column is additive and nullable, so no row needs rewriting.
  if (!db.prepare('PRAGMA table_info(model_config)').all().some(column => column.name === 'edit_url')) {
    db.exec('ALTER TABLE model_config ADD COLUMN edit_url TEXT');
  }
  // points=0 表示这个能力免费（对话默认这么配），但老库的 CHECK 要求 ≥1。
  // SQLite 无法修改 CHECK，只能重建这张小表。
  const configSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='model_config'").get()?.sql ?? '';
  if (configSchema !== '' && !configSchema.includes('points BETWEEN 0')) {
    db.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE model_config RENAME TO model_config_free_upgrade;
      CREATE TABLE model_config (
        kind TEXT PRIMARY KEY NOT NULL CHECK(kind IN ('chat','image','video')),
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        protocol TEXT NOT NULL,
        url TEXT,
        edit_url TEXT,
        model TEXT,
        points INTEGER CHECK(points IS NULL OR (points BETWEEN 0 AND 1000000)),
        timeout_ms INTEGER CHECK(timeout_ms IS NULL OR (timeout_ms BETWEEN 100 AND 120000)),
        key_sealed TEXT,
        updated INTEGER NOT NULL
      ) STRICT;
      INSERT INTO model_config(kind,enabled,protocol,url,edit_url,model,points,timeout_ms,key_sealed,updated)
        SELECT kind,enabled,protocol,url,edit_url,model,points,timeout_ms,key_sealed,updated
        FROM model_config_free_upgrade;
      DROP TABLE model_config_free_upgrade;
      COMMIT;
    `);
  }
  // max_tokens 是后加的列：推理型模型会把整份额度花在 reasoning 上、正文返回空，
  // 所以每个能力要能单独给输出上限。老库原地补一列，值留 NULL 表示「用模块默认」。
  if (!db.prepare('PRAGMA table_info(model_config)').all().some(column => column.name === 'max_tokens')) {
    db.exec('ALTER TABLE model_config ADD COLUMN max_tokens INTEGER CHECK(max_tokens IS NULL OR (max_tokens BETWEEN 16 AND 32768))');
  }
  const byKind = db.prepare('SELECT * FROM model_config WHERE kind=?');
  const upsert = db.prepare(`INSERT INTO model_config(kind,enabled,protocol,url,edit_url,model,points,timeout_ms,max_tokens,key_sealed,updated)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(kind) DO UPDATE SET enabled=excluded.enabled,protocol=excluded.protocol,url=excluded.url,
      edit_url=excluded.edit_url,model=excluded.model,points=excluded.points,timeout_ms=excluded.timeout_ms,
      max_tokens=excluded.max_tokens,key_sealed=excluded.key_sealed,updated=excluded.updated`);

  // kind -> { sealed, key } so a page render does not decrypt repeatedly.
  const opened = new Map();

  function plainKey(kind, sealed) {
    if (typeof sealed !== 'string' || sealed.length === 0) return null;
    const hit = opened.get(kind);
    if (hit && hit.sealed === sealed) return hit.key;
    opened.delete(kind);
    const material = masterKey(false);
    if (material === null) return null;
    const key = unseal(material, kind, sealed);
    if (key === null) return null;
    opened.set(kind, { sealed, key });
    return key;
  }

  const complete = row => row.enabled === 1 && typeof row.protocol === 'string' &&
    typeof row.url === 'string' && typeof row.model === 'string' && Number.isInteger(row.points);
  // Everything loadModelProviders needs, proven rather than assumed: a protocol
  // it no longer accepts, or a key this process cannot open, disables the kind.
  const usable = (kind, row) => complete(row) && acceptsProtocol(kind, row.protocol) &&
    plainKey(kind, row.key_sealed) !== null;

  function view(kind) {
    const row = byKind.get(kind);
    if (!row) {
      return Object.freeze({ kind, enabled: false, protocol: null, url: null, edit_url: null, model: null,
        points: null, timeout_ms: null, max_tokens: null, has_key: false, updated: null });
    }
    return Object.freeze({
      kind,
      // Effective, not stored: an enabled row that cannot be dispatched is
      // reported as disabled so the admin page never shows a working provider.
      enabled: usable(kind, row),
      protocol: row.protocol ?? null,
      url: row.url ?? null,
      edit_url: row.edit_url ?? null,
      model: row.model ?? null,
      points: Number.isInteger(row.points) ? row.points : null,
      timeout_ms: Number.isInteger(row.timeout_ms) ? row.timeout_ms : null,
      max_tokens: Number.isInteger(row.max_tokens) ? row.max_tokens : null,
      has_key: plainKey(kind, row.key_sealed) !== null,
      updated: Number.isInteger(row.updated) ? row.updated : null,
    });
  }

  return Object.freeze({
    list() {
      return Object.freeze(kinds.map(view));
    },

    save(kind, input) {
      if (!kinds.includes(kind)) fail('kind');
      const get = inputFields(input);
      const row = byKind.get(kind);

      const enabled = get('enabled') === undefined ? row?.enabled === 1 : booleanValue(get('enabled'), 'enabled');
      // Omitted: keep what the row already uses, else the documented default.
      // Given: the provider module decides whether it accepts it for this kind.
      const protocol = get('protocol') === undefined
        ? (typeof row?.protocol === 'string' && row.protocol !== '' ? row.protocol : defaultProtocol[kind])
        : (acceptsProtocol(kind, get('protocol')) ? get('protocol') : fail('protocol'));
      const url = get('url') === undefined ? row?.url ?? null : urlValue(get('url'), allowInsecure);
      // Only the image kind has a second endpoint (generation vs edits); every
      // other kind clears it so a leftover value can never be used.
      const editUrl = kind !== 'image' ? null
        : get('edit_url') === undefined ? row?.edit_url ?? null : urlValue(get('edit_url'), allowInsecure);
      const model = get('model') === undefined ? row?.model ?? null : modelValue(get('model'));
      const points = get('points') === undefined
        ? row?.points ?? null : integerValue(get('points'), 0, 1_000_000, 'points');
      const timeoutMs = get('timeout_ms') === undefined
        ? row?.timeout_ms ?? null : integerValue(get('timeout_ms'), 100, 120_000, 'timeout_ms');
      const maxTokens = get('max_tokens') === undefined
        ? row?.max_tokens ?? null : integerValue(get('max_tokens'), 16, 32_768, 'max_tokens');

      const apiKey = get('api_key');
      const clearKey = get('clear_key') === undefined ? false : booleanValue(get('clear_key'), 'clear_key');
      if (apiKey !== undefined && clearKey) fail('clear_key');
      if (apiKey !== undefined) apiKeyValue(apiKey);

      let sealed;
      if (clearKey) sealed = null;
      else if (apiKey !== undefined) sealed = seal(masterKey(true), kind, apiKey);
      else sealed = typeof row?.key_sealed === 'string' && row.key_sealed !== '' ? row.key_sealed : null;

      if (enabled) {
        if (typeof url !== 'string') fail('url');
        if (typeof model !== 'string') fail('model');
        if (!Number.isInteger(points)) fail('points');
        // Re-check the key that will actually be stored, so a row whose
        // ciphertext no longer opens cannot be re-enabled by a bare PATCH.
        if (sealed === null || plainKey(kind, sealed) === null) fail('api_key');
      }

      upsert.run(kind, enabled ? 1 : 0, protocol, url, editUrl, model, points, timeoutMs, maxTokens, sealed, Date.now());
      return view(kind);
    },

    registry() {
      const env = {};
      for (const kind of kinds) {
        const row = byKind.get(kind);
        if (!row || !usable(kind, row)) continue;
        const prefix = `MODEL_${kind.toUpperCase()}_`;
        env[`${prefix}PROTOCOL`] = row.protocol;
        env[`${prefix}URL`] = row.url;
        if (kind === 'image' && typeof row.edit_url === 'string' && row.edit_url !== '') {
          env.MODEL_IMAGE_EDIT_URL = row.edit_url;
        }
        env[`${prefix}API_KEY`] = plainKey(kind, row.key_sealed);
        env[`${prefix}MODEL`] = row.model;
        env[`${prefix}POINTS`] = String(row.points);
        if (Number.isInteger(row.timeout_ms)) env[`${prefix}TIMEOUT_MS`] = String(row.timeout_ms);
        if (Number.isInteger(row.max_tokens)) env[`${prefix}MAX_TOKENS`] = String(row.max_tokens);
      }
      // Final authority stays the provider module; its errors name variables only.
      return loadModelProviders(env, { fetchImpl });
    },

    capabilities() {
      const result = {};
      for (const kind of kinds) {
        const row = byKind.get(kind);
        if (!row || !usable(kind, row)) continue;
        result[kind] = Object.freeze({ enabled: true, points: row.points });
      }
      return Object.freeze(result);
    },
  });
}
