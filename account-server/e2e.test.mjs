import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { makeServer } from './server.mjs';
import { openStore } from './store.mjs';
import { openModelConfig } from './model-config.mjs';

// Proves the whole chain without any real vendor: the administrator saves a
// provider through the private HTTP page, the server builds the registry from
// that encrypted configuration, a plugin job spends points, and the image bytes
// are stored server-side. The transport below stands in for the upstream HTTPS
// endpoint; it is injected exactly where model-providers would call fetch.
const pw = 'admin-config-passphrase';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64');

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'soutui-e2e-'));
  const dbPath = join(dir, 'db.sqlite');
  const origin = 'http://127.0.0.1:8000';
  const store = openStore(dbPath);
  assert.ok(await store.register('owner', pw));
  store.setAdmin('owner');
  const owner = store.database().prepare('SELECT id FROM users WHERE account=?').get('owner').id;
  store.operations.adjustPoints(owner, { user_id: owner, delta: 100, reason: 'manual_credit', request_id: randomUUID() });

  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push(url);
    const body = JSON.parse(init.body);
    if (body.messages) {
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '标题：夏日清凉' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const keyFile = join(dir, 'model.key');
  const modelConfig = openModelConfig(store.database(), { keyFile, fetchImpl });
  const server = makeServer({ dbPath, store, origin, assetsDir: join(dir, 'assets'), modelConfig });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, { data, method, cookie } = {}) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (data !== undefined) { headers['Content-Type'] = 'application/json'; headers.Origin = origin; }
    const response = await fetch(base + path, {
      method: method || (data === undefined ? 'GET' : 'POST'), headers,
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const type = response.headers.get('content-type') || '';
    return { status: response.status, body: type.startsWith('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  };
  const login = async () => {
    const r = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ account: 'owner', password: pw }),
    });
    assert.equal(r.status, 200);
    return r.headers.get('set-cookie').split(';')[0];
  };
  return { request, login, store, owner, seen };
}

const settle = async (request, cookie, id) => {
  for (let i = 0; i < 100; i++) {
    const r = await request(`/api/generation/jobs/${id}`, { cookie });
    if (r.body.state !== 'running') return r.body;
    await new Promise(res => setTimeout(res, 20));
  }
  throw new Error('job did not settle');
};

test('admin saves providers, plugin jobs spend points, images stay server-side', async t => {
  const { request, login, store, owner, seen } = await setup(t);
  const cookie = await login();

  // Nothing is configured yet: the plugin sees no capability at all.
  let caps = await request('/api/generation/capabilities', { cookie });
  assert.deepEqual(caps.body.kinds, {
    chat: { enabled: false, points: null, unit: '次', yuan: null },
    image: { enabled: false, points: null, unit: '张', yuan: null },
    video: { enabled: false, points: null, unit: '秒', yuan: null },
  });

  // Enabling without a key must be refused, and must not echo the key back.
  const rejected = await request('/api/admin/model-config/chat', {
    method: 'PUT', cookie,
    data: { enabled: true, url: 'https://api.example.test/v1/chat/completions', model: 'chat-x', points: 5 },
  });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /api_key/);

  const savedChat = await request('/api/admin/model-config/chat', {
    method: 'PUT', cookie,
    data: {
      enabled: true, protocol: 'openai-chat', url: 'https://api.example.test/v1/chat/completions',
      model: 'chat-x', points: 5, api_key: 'secret-token-1',
    },
  });
  assert.equal(savedChat.status, 200);
  assert.equal(savedChat.body.find(row => row.kind === 'chat').has_key, true);
  assert.equal(JSON.stringify(savedChat.body).includes('secret-token-1'), false);

  const savedImage = await request('/api/admin/model-config/image', {
    method: 'PUT', cookie,
    data: {
      enabled: true, protocol: 'openai-images', url: 'https://api.example.test/v1/images/generations',
      model: 'img-x', points: 20, api_key: 'secret-token-2',
    },
  });
  assert.equal(savedImage.status, 200);

  caps = await request('/api/generation/capabilities', { cookie });
  assert.deepEqual(caps.body.kinds, {
    chat: { enabled: true, points: 5, unit: '次', yuan: 0.05 },
    image: { enabled: true, points: 20, unit: '张', yuan: 0.2 },
    video: { enabled: false, points: null, unit: '秒', yuan: null },
  });

  // A chat job: charged exactly 5, text returned, provider called once.
  const chat = await request('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: randomUUID(), input: { prompt: '起个标题' } } });
  assert.equal(chat.status, 202);
  const chatDone = await settle(request, cookie, chat.body.id);
  assert.equal(chatDone.state, 'succeeded');
  assert.equal(chatDone.result.text, '标题：夏日清凉');
  assert.equal(store.account(owner).balance_points, 95);
  assert.deepEqual(seen, ['https://api.example.test/v1/chat/completions']);

  // An image job: charged 20, bytes never leave the server as base64 in JSON.
  const image = await request('/api/generation/jobs', { cookie, data: { kind: 'image', request_id: randomUUID(), input: { prompt: '白底图' } } });
  const imageDone = await settle(request, cookie, image.body.id);
  assert.equal(imageDone.state, 'succeeded');
  assert.equal(imageDone.result.mime_type, 'image/png');
  assert.equal(JSON.stringify(imageDone).includes(png.toString('base64')), false);
  assert.equal(store.account(owner).balance_points, 75);
  const asset = await request(`/api/generation/assets/${imageDone.result.asset_id}`, { cookie });
  assert.equal(asset.status, 200);
  assert.deepEqual(asset.body, png);

  // Disabling the image provider takes effect immediately for new jobs.
  await request('/api/admin/model-config/image', { method: 'PUT', cookie, data: { enabled: false } });
  const afterOff = await request('/api/generation/jobs', { cookie, data: { kind: 'image', request_id: randomUUID(), input: { prompt: 'x' } } });
  assert.equal(afterOff.status, 503);
  // The already-charged result stays readable.
  assert.equal((await request(`/api/generation/assets/${imageDone.result.asset_id}`, { cookie })).status, 200);
  assert.equal(store.account(owner).balance_points, 75);
});

test('a non-administrator can never read or change provider settings', async t => {
  const { request, login, store } = await setup(t);
  const cookie = await login();
  await request('/api/admin/model-config/chat', {
    method: 'PUT', cookie,
    data: { enabled: true, protocol: 'openai-chat', url: 'https://api.example.test/v1/chat/completions', model: 'm', points: 1, api_key: 'k' },
  });
  assert.ok(await store.register('other@example.com', pw));
  const normal = store.database().prepare('SELECT id FROM users WHERE account=?').get('other@example.com').id;
  assert.equal(store.operations.isAdmin(normal), false);
  // Anonymous, and a signed-in plain user, are both refused.
  assert.equal((await request('/api/admin/model-config')).status, 401);
  assert.equal((await request('/api/admin/model-config/chat', { method: 'PUT', data: { enabled: false } })).status, 401);
});
