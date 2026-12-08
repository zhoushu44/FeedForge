import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { openModelConfig } from './model-config.mjs';

const secret = 'sk-test-1234567890';
const chatUrl = 'https://api.example.com/v1/chat/completions';
const publicKeys = ['edit_url', 'enabled', 'has_key', 'kind', 'max_tokens', 'model', 'points', 'protocol', 'timeout_ms', 'updated', 'url'];

const chatInput = (extra = {}) => ({
  enabled: true, protocol: 'openai-chat', url: chatUrl, model: 'chat-1', points: 7, timeout_ms: 30_000, api_key: secret, ...extra,
});

// expects a 400 that names the field and never echoes a value
function rejected400(fn, field, hint) {
  assert.throws(fn, error => {
    assert.equal(error.status, 400, `${hint || field}: ${error.message}`);
    assert.ok(error.message.includes(field), `${hint || field}: message must name ${field}, got ${error.message}`);
    assert.ok(!error.message.includes(secret), 'message must not contain the api key');
    return true;
  }, hint);
}

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'model-config-'));
  const db = new DatabaseSync(':memory:');
  const keyFile = join(dir, 'model.key');
  t.after(() => { db.close(); rmSync(dir, { force: true, recursive: true }); });
  return { dir, db, keyFile, config: openModelConfig(db, { keyFile, ...options }) };
}

test('round-trips a saved key through registry()', async t => {
  const calls = [];
  const { config } = fixture(t, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'hello there' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const saved = config.save('chat', chatInput());
  assert.deepEqual(Object.keys(saved).sort(), publicKeys);
  assert.equal(saved.kind, 'chat');
  assert.equal(saved.enabled, true);
  assert.equal(saved.has_key, true);
  assert.equal(saved.url, chatUrl);
  assert.equal(saved.timeout_ms, 30_000);
  assert.ok(Number.isInteger(saved.updated));

  const registry = config.registry();
  assert.ok(Object.isFrozen(registry));
  assert.deepEqual(Object.keys(registry), ['chat']);
  assert.equal(typeof registry.chat.run, 'function');
  assert.equal(registry.chat.points, 7);

  // The stored key only reaches the provider as the outgoing Bearer token.
  assert.deepEqual(await registry.chat.run({ prompt: 'hi' }, { id: 'req-1' }), { text: 'hello there' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, chatUrl);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${secret}`);

  assert.deepEqual(config.capabilities().chat, { enabled: true, points: 7 });
});

test('list() and the database row never reveal the key or its ciphertext', t => {
  const { config, db } = fixture(t);
  config.save('chat', chatInput());
  config.save('image', { enabled: true, protocol: 'trusted-media-v1', url: 'https://media.example.com/generate', model: 'img-1', points: 12, api_key: 'img-key-abcdef' });

  const list = config.list();
  assert.equal(list.length, 3);
  assert.deepEqual(list.map(view => view.kind), ['chat', 'image', 'video']);
  for (const view of list) assert.deepEqual(Object.keys(view).sort(), publicKeys);

  const serialized = JSON.stringify(list);
  assert.ok(!serialized.includes(secret), 'list() must not leak the api key');
  assert.ok(!serialized.includes('img-key-abcdef'));
  assert.ok(!/api_key|key_sealed|ciphertext/i.test(serialized), 'list() must not expose key field names');

  const rows = db.prepare('SELECT * FROM model_config').all();
  const sealed = rows.map(row => row.key_sealed).filter(Boolean);
  assert.equal(sealed.length, 2);
  for (const row of rows) assert.ok(!JSON.stringify(row).includes(secret));
  for (const value of sealed) {
    assert.ok(!serialized.includes(value), 'list() must not expose ciphertext');
    assert.ok(!value.includes(secret), 'ciphertext must not embed the plaintext');
    assert.ok(Buffer.from(value, 'base64').length > 12 + 16);
  }
  // Different rows, different IVs: identical keys never produce identical rows.
  const same = fixture(t);
  same.config.save('chat', chatInput());
  same.config.save('image', { enabled: true, protocol: 'trusted-media-v1', url: 'https://media.example.com/generate', model: 'img-1', points: 12, api_key: secret });
  const twice = same.db.prepare("SELECT key_sealed FROM model_config ORDER BY kind").all().map(row => row.key_sealed);
  assert.notEqual(twice[0], twice[1]);
});

test('clear_key removes the key and disables the kind', t => {
  const { config, db } = fixture(t);
  config.save('chat', chatInput());

  // Clearing while enabled would leave an unusable provider: reject, keep the key.
  rejected400(() => config.save('chat', { clear_key: true }), 'api_key');
  assert.equal(config.list()[0].has_key, true);

  const cleared = config.save('chat', { clear_key: true, enabled: false });
  assert.equal(cleared.has_key, false);
  assert.equal(cleared.enabled, false);
  assert.equal(db.prepare("SELECT key_sealed FROM model_config WHERE kind='chat'").get().key_sealed, null);
  assert.deepEqual(Object.keys(config.registry()), []);
  assert.deepEqual(Object.keys(config.capabilities()), []);

  // Re-arming requires a fresh key.
  rejected400(() => config.save('chat', { enabled: true }), 'api_key');
  const again = config.save('chat', { enabled: true, api_key: 'sk-second-key' });
  assert.equal(again.has_key, true);
  assert.equal(config.capabilities().chat.points, 7);
});

test('enabling without a key is rejected', t => {
  const { config } = fixture(t);
  const { api_key: _omitted, ...withoutKey } = chatInput();
  rejected400(() => config.save('chat', withoutKey), 'api_key');
  assert.deepEqual(Object.keys(config.registry()), []);

  // A disabled row can be stored without any key...
  const disabled = config.save('image', { enabled: false, protocol: 'trusted-media-v1', url: 'https://media.example.com/gen', model: 'img-1', points: 3 });
  assert.equal(disabled.has_key, false);
  assert.equal(disabled.protocol, 'trusted-media-v1');
  // ...but it cannot be switched on without one.
  rejected400(() => config.save('image', { enabled: true }), 'api_key');
  assert.equal(config.capabilities().image, undefined);
});

test('rejects unknown and non-data fields', t => {
  const { config } = fixture(t);
  rejected400(() => config.save('chat', chatInput({ apiKey: 'x' })), 'apiKey');
  rejected400(() => config.save('chat', { ...chatInput(), ['a'.repeat(5000)]: 1 }), '未知字段');
  const accessor = chatInput();
  Object.defineProperty(accessor, 'secret', { get: () => 'x', enumerable: true, configurable: true });
  rejected400(() => config.save('chat', accessor), 'secret');
  rejected400(() => config.save('audio', chatInput()), 'kind');
  rejected400(() => config.save('chat', null), 'input');
  // No row was created by any rejected save.
  assert.equal(config.list()[0].enabled, false);
  assert.equal(config.list()[0].updated, null);
});

test('rejects non-https, credentialed, query and fragment URLs', t => {
  const { config } = fixture(t);
  const bad = [
    'http://api.example.com/v1/chat',
    'https://user:pass@api.example.com/v1/chat',
    'https://user@api.example.com/v1/chat',
    'https://api.example.com/v1/chat?token=1',
    'https://api.example.com/v1/chat#frag',
    'https://api.example.com/v1\\chat',
    'https:///no-host',
    `https://${'a'.repeat(2040)}.example.com/v1`,
  ];
  for (const url of bad) rejected400(() => config.save('chat', chatInput({ url })), 'url', `url ${url}`);
  rejected400(() => config.save('chat', chatInput({ url: 42 })), 'url');
  // A bare https origin with no path is accepted and normalised.
  assert.equal(config.save('chat', chatInput({ url: 'https://api.example.com' })).url, 'https://api.example.com/');
});

// A gateway that only speaks plain HTTP on another box is a real deployment: the
// operator has to open it explicitly, and the default must stay closed.
test('plain http outside loopback needs the explicit opt-in', t => {
  const { dir, db } = fixture(t);
  const plain = 'http://45.205.27.41:3001/v1/chat/completions';

  const strict = openModelConfig(db, { keyFile: join(dir, 'strict.key') });
  rejected400(() => strict.save('chat', chatInput({ url: plain })), 'url');
  // Loopback stays allowed either way.
  assert.equal(strict.save('chat', chatInput({ url: 'http://127.0.0.1:3001/v1/chat/completions' })).url,
    'http://127.0.0.1:3001/v1/chat/completions');

  // Its own database and key ring: a row sealed under one master key cannot be
  // re-opened by the other, and that is exactly what the opt-in test must avoid.
  const relaxedDb = new DatabaseSync(':memory:');
  t.after(() => relaxedDb.close());
  const relaxed = openModelConfig(relaxedDb, { keyFile: join(dir, 'relaxed.key'), allowInsecureUrl: true });
  const saved = relaxed.save('chat', chatInput({ url: plain }));
  assert.equal(saved.url, plain);
  assert.equal(saved.enabled, true);
});

test('rejects malformed model, api_key, protocol, enabled', t => {
  const { config } = fixture(t);
  for (const model of ['', '-chat', 'has space', 'a'.repeat(129)]) rejected400(() => config.save('chat', chatInput({ model })), 'model');
  for (const apiKey of ['', 'sk key', 'a'.repeat(1025), 42]) rejected400(() => config.save('chat', chatInput({ api_key: apiKey })), 'api_key');
  rejected400(() => config.save('chat', chatInput({ protocol: 'trusted-media-v1' })), 'protocol');
  rejected400(() => config.save('chat', chatInput({ enabled: 'true' })), 'enabled');
  rejected400(() => config.save('chat', chatInput({ clear_key: 'yes' })), 'clear_key');
  rejected400(() => config.save('chat', chatInput({ clear_key: true })), 'clear_key');
  assert.equal(config.save('chat', chatInput()).model, 'chat-1');
});

test('accepts per kind exactly the protocols the provider module supports', t => {
  const fresh = fixture(t);
  // Defaults for a brand-new row.
  assert.equal(fresh.config.save('image', { enabled: false }).protocol, 'openai-images');
  assert.equal(fresh.config.save('video', { enabled: false }).protocol, 'trusted-media-v1');
  assert.equal(fresh.config.save('chat', { enabled: false }).protocol, 'openai-chat');

  // image has two adapters; both are accepted and the stored one is kept.
  assert.equal(fresh.config.save('image', { protocol: 'trusted-media-v1' }).protocol, 'trusted-media-v1');
  assert.equal(fresh.config.save('image', { model: 'img-1' }).protocol, 'trusted-media-v1');
  assert.equal(fresh.config.save('image', { protocol: 'openai-images' }).protocol, 'openai-images');

  // Chat and video have one adapter each; "disabled" is not a protocol value.
  rejected400(() => fresh.config.save('chat', chatInput({ protocol: 'openai-images' })), 'protocol');
  rejected400(() => fresh.config.save('video', { enabled: false, protocol: 'openai-images' }), 'protocol');
  rejected400(() => fresh.config.save('image', { enabled: false, protocol: 'disabled' }), 'protocol');
  rejected400(() => fresh.config.save('image', { enabled: false, protocol: '' }), 'protocol');
  rejected400(() => fresh.config.save('image', { enabled: false, protocol: 7 }), 'protocol');
});

test('bounds points and timeout_ms', t => {
  const { config } = fixture(t);
  // 0 合法（免费能力），负数、超上限、非整数都不行。
  for (const points of [-1, 1_000_001, 1.5, '5', null]) {
    rejected400(() => config.save('chat', chatInput({ points })), 'points', `points ${String(points)}`);
  }
  // 首次建行时不带 points 仍然要报错（0 是「显式免费」，不是「没配」）。
  rejected400(() => config.save('chat', { enabled: true, url: chatUrl, model: 'chat-1', api_key: secret }), 'points');
  assert.equal(config.save('chat', chatInput({ points: 0 })).points, 0);
  assert.deepEqual(config.capabilities().chat, { enabled: true, points: 0 });
  for (const timeout_ms of [99, 0, 120_001, 1.5, '30000']) {
    rejected400(() => config.save('chat', chatInput({ timeout_ms })), 'timeout_ms', `timeout ${timeout_ms}`);
  }
  assert.equal(config.save('chat', chatInput({ points: 1, timeout_ms: 100 })).points, 1);
  assert.equal(config.save('chat', chatInput({ points: 1_000_000, timeout_ms: 120_000 })).timeout_ms, 120_000);
  assert.equal(config.list()[0].points, 1_000_000);
});

test('bounds max_tokens and keeps it out of the way when unset', t => {
  const { config } = fixture(t);
  for (const max_tokens of [15, 0, 32_769, 1.5, '4096', null]) {
    rejected400(() => config.save('chat', chatInput({ max_tokens })), 'max_tokens', `max_tokens ${String(max_tokens)}`);
  }
  // 不填就不写：交给 provider 模块的默认值（对话 4096），老库不需要迁移数据。
  assert.equal(config.save('chat', chatInput()).max_tokens, null);
  assert.equal(config.save('chat', chatInput({ max_tokens: 16 })).max_tokens, 16);
  assert.equal(config.save('chat', chatInput({ max_tokens: 32_768 })).max_tokens, 32_768);
  // 局部保存不动它。
  assert.equal(config.save('chat', { points: 3 }).max_tokens, 32_768);
  assert.equal(config.registry().chat.points, 3);
});

test('partial saves keep the stored key and untouched fields', t => {
  const { config } = fixture(t);
  config.save('chat', chatInput());
  const patched = config.save('chat', { points: 42 });
  assert.equal(patched.points, 42);
  assert.equal(patched.has_key, true);
  assert.equal(patched.url, chatUrl);
  assert.equal(patched.model, 'chat-1');
  assert.equal(patched.timeout_ms, 30_000);
  assert.equal(config.capabilities().chat.points, 42);
  // Omitting optional fields never clears them; null is a value, not "unset".
  rejected400(() => config.save('chat', { timeout_ms: null }), 'timeout_ms');
  rejected400(() => config.save('chat', { url: null }), 'url');
  assert.equal(config.list()[0].timeout_ms, 30_000);
});

test('creates a 0600 key file once and reuses it across reopen', t => {
  const { config, db, dir, keyFile } = fixture(t);
  assert.equal(existsSync(keyFile), false, 'reading config must not create a key file');

  config.save('chat', chatInput());
  const text = readFileSync(keyFile, 'utf8');
  assert.equal(Buffer.from(text.trim(), 'base64').length, 32);
  if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o777, 0o600);

  const reopened = openModelConfig(db, { keyFile });
  const view = reopened.list()[0];
  assert.equal(view.has_key, true);
  assert.equal(view.enabled, true);
  assert.equal(view.model, 'chat-1');
  assert.equal(readFileSync(keyFile, 'utf8'), text, 'the key file is reused, not rewritten');
  assert.equal(typeof reopened.registry().chat.run, 'function');
  assert.deepEqual(reopened.capabilities().chat, { enabled: true, points: 7 });

  // Reading configuration never mints a key file, and a missing key fails closed.
  const unusedKey = join(dir, 'unused.key');
  const unused = openModelConfig(db, { keyFile: unusedKey });
  assert.equal(unused.list()[0].has_key, false);
  assert.deepEqual(unused.capabilities(), {});
  assert.deepEqual(unused.registry(), {});
  assert.equal(existsSync(unusedKey), false, 'a missing key file must not be created by reads');
});

test('refuses a key path that is not a regular file', t => {
  const { dir, db, keyFile } = fixture(t);
  const sub = join(dir, 'keys-as-directory');
  mkdirSync(sub);
  const viaDirectory = openModelConfig(db, { keyFile: sub });
  assert.throws(() => viaDirectory.save('chat', chatInput()), /不是普通文件/);

  if (process.platform !== 'win32') {
    openModelConfig(db, { keyFile }).save('chat', chatInput());
    const link = join(dir, 'linked.key');
    symlinkSync(keyFile, link);
    const viaLink = openModelConfig(db, { keyFile: link });
    assert.throws(() => viaLink.save('image', { enabled: false, api_key: 'k'.repeat(8) }), /不是普通文件/);
  }
});

test('a wrong master key fails closed without throwing', t => {
  const { dir, db, keyFile } = fixture(t);
  const first = openModelConfig(db, { keyFile });
  first.save('chat', chatInput());
  first.save('image', { enabled: true, protocol: 'trusted-media-v1', url: 'https://media.example.com/generate', model: 'img-1', points: 12, api_key: 'img-key-abcdef' });
  assert.deepEqual(Object.keys(first.capabilities()).sort(), ['chat', 'image']);

  const wrong = join(dir, 'other.key');
  writeFileSync(wrong, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 });
  const second = openModelConfig(db, { keyFile: wrong });

  const list = second.list();
  assert.equal(list.length, 3);
  for (const view of list) {
    assert.equal(view.enabled, false, `${view.kind} must be disabled`);
    assert.equal(view.has_key, false, `${view.kind} must not claim a usable key`);
  }
  // Metadata is still visible to the admin so the failure is diagnosable.
  assert.equal(list[0].model, 'chat-1');
  assert.equal(list[0].url, chatUrl);
  assert.deepEqual(second.capabilities(), {});
  const registry = second.registry();
  assert.ok(Object.isFrozen(registry));
  assert.deepEqual(registry, {});

  // A missing key file behaves the same way, and is not created by reading.
  const third = openModelConfig(db, { keyFile: join(dir, 'absent.key') });
  assert.equal(third.list()[0].has_key, false);
  assert.deepEqual(third.registry(), {});
  assert.equal(existsSync(join(dir, 'absent.key')), false);
});

test('a ciphertext moved to another kind does not open', t => {
  const { config, db } = fixture(t);
  config.save('chat', chatInput());
  const sealed = db.prepare("SELECT key_sealed FROM model_config WHERE kind='chat'").get().key_sealed;
  // Same master key, same bytes, different kind: the AAD binding refuses it.
  db.prepare(`INSERT INTO model_config(kind,enabled,protocol,url,model,points,timeout_ms,key_sealed,updated)
    VALUES('video',1,'trusted-media-v1','https://media.example.com/gen','vid-1',3,60000,?,1)`).run(sealed);
  const list = config.list();
  assert.equal(list.find(view => view.kind === 'video').enabled, false);
  assert.equal(list.find(view => view.kind === 'chat').enabled, true);
});

test('a mirrored row whose plaintext changed under us fails closed', t => {
  const { config, db } = fixture(t);
  config.save('chat', chatInput());
  db.prepare("UPDATE model_config SET key_sealed='not-a-ciphertext' WHERE kind='chat'").run();
  const view = config.list()[0];
  assert.equal(view.enabled, false);
  assert.equal(view.has_key, false);
  assert.deepEqual(config.registry(), {});
});
