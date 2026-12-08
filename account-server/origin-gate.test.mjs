import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { makeServer } from './server.mjs';
import { openStore } from './store.mjs';

// The plugin talks to the server from two very different places: its own options
// page (Origin: chrome-extension://<id>) and the bridge running inside a https
// shop page (Bearer token, no cookie). Both must be able to write. A page on any
// other origin must not. And while users migrate off the bare IP, the old origin
// stays usable as an alias instead of breaking every button.
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'soutui-origin-'));
  const dbPath = join(dir, 'db.sqlite');
  const store = openStore(dbPath);
  assert.ok(await store.register('owner', 'origin-gate-pass'));
  const server = makeServer({
    dbPath, store,
    origin: 'https://st.example.test',
    originAliases: ['http://127.0.0.1:8000'],
    allowRegistration: true,
    assetsDir: join(dir, 'assets'),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, origin, body = {}) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify(body),
  });
  return { post };
}

test('站点自身来源可写', async (t) => {
  const { post } = await setup(t);
  const response = await post('/api/auth/code', 'https://st.example.test', { email: 'a@b.test' });
  assert.notEqual(response.status, 403, '主来源不应被判来源不匹配');
});

test('迁移期别名来源可写', async (t) => {
  const { post } = await setup(t);
  const response = await post('/api/auth/code', 'http://127.0.0.1:8000', { email: 'a@b.test' });
  assert.notEqual(response.status, 403, '别名来源不应被判来源不匹配');
});

test('外部来源被拒', async (t) => {
  const { post } = await setup(t);
  const response = await post('/api/auth/code', 'https://evil.example.test', { email: 'a@b.test' });
  assert.equal(response.status, 403);
});

test('扩展页可在非登录接口上写（充值要用）', async (t) => {
  const { post } = await setup(t);
  const response = await post('/api/pay/create', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', { pack: 'starter' });
  assert.notEqual(response.status, 403, '扩展来源不应被判来源不匹配');
  assert.equal(response.status, 401, '未登录应是没有会话，而不是来源问题');
});
