import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { makeServer } from './server.mjs';
import { openStore } from './store.mjs';

const pw = 'generation-test-passphrase';
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

async function setup(t, providers, { points = 50 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'soutui-gen-'));
  const dbPath = join(dir, 'test.sqlite');
  const origin = 'http://127.0.0.1:8000';
  const store = openStore(dbPath);
  for (const email of ['admin', 'user-a', 'user-b']) {
    assert.ok(await store.register(email, pw));
  }
  store.setAdmin('admin');
  const admin = store.account(store.database().prepare('SELECT id FROM users WHERE account=?').get('admin').id);
  const me = store.database().prepare('SELECT id FROM users WHERE account=?').get('user-a').id;
  const other = store.database().prepare('SELECT id FROM users WHERE account=?').get('user-b').id;
  if (points > 0) store.operations.adjustPoints(admin.id, { user_id: me, delta: points, reason: 'manual_credit', request_id: randomUUID() });
  let registry = providers;
  const modelConfig = { registry: () => registry, list: () => [], save: async () => {} };
  const server = makeServer({ dbPath, store, origin, assetsDir: join(dir, 'assets'), modelConfig });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { cookie, data, bearer } = {}) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (bearer) headers.Authorization = 'Bearer ' + bearer;
    if (data !== undefined) { headers['Content-Type'] = 'application/json'; headers.Origin = origin; }
    const response = await fetch(base + path,
      { method: data === undefined ? 'GET' : 'POST', headers, body: data === undefined ? undefined : JSON.stringify(data) });
    const type = response.headers.get('content-type') || '';
    return { status: response.status, body: type.startsWith('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  };
  call.base = base;
  const login = async email => {
    const r = await fetch(`${base}/api/auth/login`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ account: email, password: pw }) });
    assert.equal(r.status, 200);
    return r.headers.get('set-cookie').split(';')[0];
  };
  return { dir, store, call, login, me, other, setRegistry: next => { registry = next; } };
}

const waitFor = async (call, cookie, id) => {
  for (let i = 0; i < 100; i++) {
    const r = await call(`/api/generation/jobs/${id}`, { cookie });
    if (r.body.state !== 'running') return r.body;
    await new Promise(res => setTimeout(res, 20));
  }
  throw new Error('job did not settle');
};

test('a chat job charges the configured points exactly once', async t => {
  let calls = 0;
  const { call, login, store, me } = await setup(t, {
    chat: { points: 3, run: async input => { calls++; return { text: '优化后：' + input.prompt }; } },
  });
  const cookie = await login('user-a');
  const requestId = randomUUID();
  const created = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: requestId, input: { prompt: '写个标题' } } });
  assert.equal(created.status, 202);
  const done = await waitFor(call, cookie, created.body.id);
  assert.equal(done.state, 'succeeded');
  assert.equal(done.result.text, '优化后：写个标题');
  assert.equal(done.points, 3);
  assert.equal(store.account(me).balance_points, 47);
  // Replaying the same request id returns the same job and never dispatches again.
  const replay = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: requestId, input: { prompt: '写个标题' } } });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.id, created.body.id);
  assert.equal(calls, 1);
  assert.equal(store.account(me).balance_points, 47);
  // A different payload under the same id is a conflict.
  const conflict = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: requestId, input: { prompt: '换个' } } });
  assert.equal(conflict.status, 409);
  // The personal-centre job list shows it once, with its charge.
  const list = await call('/api/generation/jobs', { cookie });
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].state, 'succeeded');
  assert.equal(list.body[0].points, 3);
});

test('insufficient points never dispatch, and images are stored per owner', async t => {
  let calls = 0;
  const { call, login, store, me, dir } = await setup(t, {
    image: { points: 10, run: async () => { calls++; return { data: png, mime_type: 'image/png' }; } },
  }, { points: 5 });
  const cookie = await login('user-a');
  const poor = await call('/api/generation/jobs', { cookie, data: { kind: 'image', request_id: randomUUID(), input: { prompt: '白底图' } } });
  assert.equal(poor.status, 402);
  assert.equal(calls, 0);

  const adminId = store.database().prepare('SELECT id FROM users WHERE account=?').get('admin').id;
  store.operations.adjustPoints(adminId, { user_id: me, delta: 20, reason: 'manual_credit', request_id: randomUUID() });

  const ok = await call('/api/generation/jobs', { cookie, data: { kind: 'image', request_id: randomUUID(), input: { prompt: '白底图', aspect_ratio: '1:1' } } });
  assert.equal(ok.status, 202);
  const done = await waitFor(call, cookie, ok.body.id);
  assert.equal(done.state, 'succeeded');
  assert.match(done.result.asset_id, /^[0-9a-f-]{36}$/);
  assert.equal(done.result.mime_type, 'image/png');
  assert.equal('data' in done.result, false);

  const asset = await call(`/api/generation/assets/${done.result.asset_id}`, { cookie });
  assert.equal(asset.status, 200);
  assert.deepEqual(asset.body, png);
  assert.ok((await readdir(join(dir, 'assets'))).includes(done.result.asset_id + '.bin'));

  const otherCookie = await login('user-b');
  assert.equal((await call(`/api/generation/assets/${done.result.asset_id}`, { cookie: otherCookie })).status, 404);
  assert.equal(store.account(me).balance_points, 15);
});

test('definitive failure releases the hold, an unknown outcome keeps it for review', async t => {
  let mode = 'definitive';
  const { call, login, store, me } = await setup(t, {
    chat: {
      points: 4,
      run: async () => {
        if (mode === 'definitive') throw Object.assign(new Error('no'), { code: 'MODEL_UPSTREAM_REJECTED', definitive: true });
        throw Object.assign(new Error('unknown'), { code: 'MODEL_UPSTREAM_UNKNOWN', definitive: false });
      },
    },
  }, { points: 20 });
  const cookie = await login('user-a');
  const first = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: randomUUID(), input: { prompt: 'x' } } });
  const failed = await waitFor(call, cookie, first.body.id);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error.code, 'MODEL_UPSTREAM_REJECTED');
  assert.equal(store.account(me).balance_points, 20);

  mode = 'ambiguous';
  const second = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: randomUUID(), input: { prompt: 'y' } } });
  const review = await waitFor(call, cookie, second.body.id);
  assert.equal(review.state, 'review');
  assert.equal(review.error.code, 'MODEL_UPSTREAM_UNKNOWN');
  // The hold stays: an unknown outcome must not be refunded automatically.
  assert.equal(store.account(me).balance_points, 16);
});

test('a free chat provider runs with no balance and spends nothing', async t => {
  let calls = 0;
  // points: 0 = 免费能力（对话现在就是这么配的）。余额 0 也要能跑，且分文不扣。
  const { call, login, store, me } = await setup(t, {
    chat: { points: 0, run: async () => { calls++; return { text: '免费回答' }; } },
  }, { points: 0 });
  const cookie = await login('user-a');
  assert.equal(store.account(me).balance_points, 0);

  const created = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: randomUUID(), input: { prompt: '你好' } } });
  assert.equal(created.status, 202);
  const done = await waitFor(call, cookie, created.body.id);
  assert.equal(done.state, 'succeeded');
  assert.equal(done.result.text, '免费回答');
  assert.equal(done.points, 0);
  assert.equal(calls, 1);
  assert.equal(store.account(me).balance_points, 0);
  assert.equal(store.database().prepare("SELECT COUNT(*) AS n FROM model_jobs WHERE points = 0 AND state = 'succeeded'").get().n, 1);

  // 价格表如实报 0 点 / ¥0.00，前端能显示「免费」。
  const caps = await call('/api/generation/capabilities', { cookie });
  assert.deepEqual(caps.body.kinds.chat, { enabled: true, points: 0, unit: '次', yuan: 0 });
});

test('a disabled capability is refused and invalid input never reserves', async t => {
  const { call, login, store, me } = await setup(t, { chat: { points: 2, run: async () => ({ text: 'ok' }) } });
  const cookie = await login('user-a');
  const off = await call('/api/generation/jobs', { cookie, data: { kind: 'video', request_id: randomUUID(), input: { prompt: 'x' } } });
  assert.equal(off.status, 503);
  const caps = await call('/api/generation/capabilities', { cookie });
  assert.deepEqual(caps.body.kinds, {
    chat: { enabled: true, points: 2, unit: '次', yuan: 0.02 },
    image: { enabled: false, points: null, unit: '张', yuan: null },
    video: { enabled: false, points: null, unit: '秒', yuan: null },
  });
  const bad = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: randomUUID(), input: { prompt: 'x', extra: 1 } } });
  assert.equal(bad.status, 400);
  const noPrompt = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: randomUUID(), input: {} } });
  assert.equal(noPrompt.status, 400);
  assert.equal(store.account(me).balance_points, 50);
});

test('a reference photo uploads once and backs an image job by id', async t => {
  let received = null;
  const { call, login, store, me } = await setup(t, {
    image: {
      points: 12,
      run: async input => { received = input; return { data: png, mime_type: 'image/png' }; },
    },
  });
  const cookie = await login('user-a');

  const uploaded = await call('/api/generation/uploads', {
    cookie, data: { mime_type: 'image/png', data_base64: png.toString('base64') },
  });
  assert.equal(uploaded.status, 201);
  assert.match(uploaded.body.upload_id, /^[0-9a-f-]{36}$/);
  assert.equal(uploaded.body.mime_type, 'image/png');

  const job = await call('/api/generation/jobs', {
    cookie,
    data: { kind: 'image', request_id: randomUUID(), input: { prompt: '改一下背景', reference_upload_id: uploaded.body.upload_id } },
  });
  assert.equal(job.status, 202);
  const done = await waitFor(call, cookie, job.body.id);
  assert.equal(done.state, 'succeeded');
  // The provider received the bytes, and the job body never carried them.
  assert.equal(received.reference.mime_type, 'image/png');
  assert.deepEqual(Buffer.from(received.reference.data), png);
  assert.equal('reference_upload_id' in received, false);

  // The same upload backs a second job without being re-sent.
  const again = await call('/api/generation/jobs', {
    cookie,
    data: { kind: 'image', request_id: randomUUID(), input: { prompt: '再来一张', reference_upload_id: uploaded.body.upload_id } },
  });
  assert.equal(again.status, 202);
  assert.equal((await waitFor(call, cookie, again.body.id)).state, 'succeeded');
  assert.equal(store.account(me).balance_points, 50 - 24);
});

test('uploads reject oversized, mislabelled and non-image payloads', async t => {
  const { call, login, store, me } = await setup(t, { image: { points: 1, run: async () => ({ data: png, mime_type: 'image/png' }) } });
  const cookie = await login('user-a');
  const text = Buffer.from('not an image at all').toString('base64');
  assert.equal((await call('/api/generation/uploads', { cookie, data: { mime_type: 'image/png', data_base64: text } })).status, 415);
  assert.equal((await call('/api/generation/uploads', { cookie, data: { mime_type: 'image/gif', data_base64: png.toString('base64') } })).status, 415);
  assert.equal((await call('/api/generation/uploads', { cookie, data: { mime_type: 'image/png', data_base64: '!!!' } })).status, 400);
  assert.equal((await call('/api/generation/uploads', { cookie, data: { mime_type: 'image/png' } })).status, 400);
  // An unknown reference id never reaches a provider and never reserves points.
  assert.equal((await call('/api/generation/jobs', {
    cookie, data: { kind: 'image', request_id: randomUUID(), input: { prompt: 'x', reference_upload_id: randomUUID() } },
  })).status, 400);
  assert.equal(store.account(me).balance_points, 50);
});

test('a job result carries a link that works without a session', async t => {
  const { call, login } = await setup(t, { image: { points: 3, run: async () => ({ data: png, mime_type: 'image/png' }) } });
  const cookie = await login('user-a');
  const job = await call('/api/generation/jobs', { cookie, data: { kind: 'image', request_id: randomUUID(), input: { prompt: '白底图' } } });
  const done = await waitFor(call, cookie, job.body.id);
  assert.match(done.result.url, /^\/api\/generation\/assets\/[0-9a-f-]{36}\?t=/);

  // The plugin's page contexts cannot send a cookie, so the link alone is enough.
  const link = new URL(done.result.url, 'http://127.0.0.1:1');
  assert.equal(link.pathname.startsWith('/api/generation/assets/'), true);
  const absolute = new URL(link.pathname + link.search, call.base).toString();
  const anonymous = await fetch(absolute);
  assert.equal(anonymous.status, 200);
  assert.deepEqual(Buffer.from(await anonymous.arrayBuffer()), png);

  // A tampered signature, and a link re-pointed at another asset, both fail.
  const [path, token] = done.result.url.split('?t=');
  // Flip a character in the middle. The final base64url character only carries
  // padding bits, so changing it sometimes decodes to the very same signature.
  const forgedToken = token.slice(0, 5) + (token[5] === 'A' ? 'B' : 'A') + token.slice(6);
  const forged = `${path}?t=${forgedToken}`;
  assert.equal((await fetch(new URL(forged, call.base))).status, 404);
  const swapped = `/api/generation/assets/${randomUUID()}?t=${token}`;
  assert.equal((await fetch(new URL(swapped, call.base))).status, 404);
});

test('an operator resolves an unknown outcome from the review queue', async t => {
  const { call, login, store, me } = await setup(t, {
    chat: {
      points: 5,
      run: async () => { throw Object.assign(new Error('timeout'), { code: 'MODEL_UPSTREAM_UNKNOWN', definitive: false }); },
    },
  }, { points: 20 });
  const cookie = await login('user-a');
  const created = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: randomUUID(), input: { prompt: 'x' } } });
  const review = await waitFor(call, cookie, created.body.id);
  assert.equal(review.state, 'review');
  assert.equal(store.account(me).balance_points, 15);

  // The user sees it queued, but only an administrator may act on it.
  assert.equal((await call('/api/admin/generation', { cookie })).status, 403);
  const adminCookie = await login('admin');
  const queue = await call('/api/admin/generation?state=review', { cookie: adminCookie });
  assert.equal(queue.body.length, 1);
  assert.equal(queue.body[0].id, review.id);

  const refunded = await call(`/api/admin/generation/${review.id}/resolve`, { cookie: adminCookie, data: { outcome: 'refunded' } });
  assert.equal(refunded.body.state, 'failed');
  assert.equal(store.account(me).balance_points, 20);
  // Resolving twice is refused rather than double-refunding.
  assert.equal((await call(`/api/admin/generation/${review.id}/resolve`, { cookie: adminCookie, data: { outcome: 'refunded' } })).status, 409);

  // A second unknown outcome can instead be confirmed as a real charge.
  const second = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: randomUUID(), input: { prompt: 'y' } } });
  const parked = await waitFor(call, cookie, second.body.id);
  assert.equal(parked.state, 'review');
  const charged = await call(`/api/admin/generation/${parked.id}/resolve`, { cookie: adminCookie, data: { outcome: 'charged' } });
  assert.equal(charged.body.state, 'succeeded');
  assert.equal(store.account(me).balance_points, 15);
  assert.equal((await call(`/api/admin/generation/${parked.id}/resolve`, { cookie: adminCookie, data: { outcome: 'maybe' } })).status, 400);
});

test('anonymous callers cannot create or read jobs', async t => {
  const { call, login } = await setup(t, { chat: { points: 1, run: async () => ({ text: 'ok' }) } });
  const cookie = await login('user-a');
  const created = await call('/api/generation/jobs', { cookie, data: { kind: 'chat', request_id: randomUUID(), input: { prompt: 'x' } } });
  const job = await waitFor(call, cookie, created.body.id);
  assert.equal((await call('/api/generation/jobs', { data: { kind: 'chat', request_id: randomUUID(), input: { prompt: 'x' } } })).status, 401);
  assert.equal((await call(`/api/generation/jobs/${job.id}`)).status, 401);
  assert.equal((await call(`/api/generation/assets/${job.result.asset_id ?? randomUUID()}`)).status, 401);
});

test('a video job is billed per second, and a missing length bills the default', async t => {
  const lengths = [];
  const { call, login, store } = await setup(t, {
    video: { points: 10, run: async input => { lengths.push(input.duration_seconds); return { data: png, mime_type: 'video/mp4' }; } },
  }, { points: 500 });
  const cookie = await login('user-a');

  const seven = await call('/api/generation/jobs', {
    cookie, data: { kind: 'video', request_id: randomUUID(), input: { prompt: '带货短视频', duration_seconds: 7 } },
  });
  assert.equal(seven.status, 202);
  assert.equal(seven.body.points, 70); // 10 点/秒 × 7 秒
  const settled = await waitFor(call, cookie, seven.body.id);
  assert.equal(settled.state, 'succeeded');
  assert.equal(lengths.at(-1), 7);
  assert.equal(store.account(store.find('user-a')).balance_points, 430);

  // No length on the wire: the job is charged and rendered at the default 5 s,
  // so the estimate the user saw matches what is taken.
  const short = await call('/api/generation/jobs', {
    cookie, data: { kind: 'video', request_id: randomUUID(), input: { prompt: '三秒?' } },
  });
  assert.equal(short.body.points, 50);
  assert.equal((await waitFor(call, cookie, short.body.id)).state, 'succeeded');
  assert.equal(lengths.at(-1), 5);
  assert.equal(store.account(store.find('user-a')).balance_points, 380);

  // The price list the pages read reports money, not just points.
  const caps = await call('/api/generation/capabilities', { cookie });
  assert.deepEqual(caps.body.kinds.video, { enabled: true, points: 10, unit: '秒', yuan: 0.1 });
});
