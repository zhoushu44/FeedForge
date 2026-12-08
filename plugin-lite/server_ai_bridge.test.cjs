'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
const origin = 'https://account.example:8443';
const UPLOAD_ID = '11111111-2222-4333-8444-555555555555';
const ASSET_PATH = '/api/generation/assets/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee?t=9999999999999.sig';
const plain = (value) => JSON.parse(JSON.stringify(value));

// A real PNG signature so the bridge's magic-byte sniffing accepts it.
const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const pngBase64 = Buffer.from(pngBytes).toString('base64');
const pngDataUrl = 'data:image/png;base64,' + pngBase64;

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const job = (overrides = {}) => ({
  id: randomUUID(), kind: 'image', points: 5, state: 'running', result: null, error: null, pollAfterMs: 0, ...overrides
});

const CAPS = { demo: false, kinds: {
  chat: { enabled: true, points: 1, unit: '次', yuan: '0.01' },
  image: { enabled: true, points: 5, unit: '张', yuan: '0.05' },
  video: { enabled: true, points: 10, unit: '秒', yuan: '0.10' }
} };

function boot({ configured = origin, cookie = { value: 'test-session' }, submit, poll, me, capabilities, globals, stored = {}, upload } = {}) {
  const requests = [];
  const storage = { ...stored };
  const cookieReads = [];
  const state = { cookie };
  const PlatformClient = {};
  const submitted = [];
  const polled = new Map();

  const defaultSubmit = () => ({ status: 202, body: job() });
  const defaultPoll = (id) => ({ status: 200, body: job({ id, state: 'succeeded', result: { asset_id: 'a', mime_type: 'image/png', url: ASSET_PATH } }) });

  const fetchStub = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ url: String(url), options, body });
    if (!String(url).startsWith(origin)) throw new Error('unexpected host: ' + url);
    const route = String(url).slice(origin.length);
    if (route === '/api/me') {
      if (typeof me === 'function') {
        const script = me();
        return reply(script.status, script.body);
      }
      return reply(200, me || { account: 'demo', display_name: 'Demo', balance_points: 120, admin: false });
    }
    if (route === '/api/generation/capabilities') {
      return reply(200, capabilities || CAPS);
    }
    if (route === '/api/generation/uploads') {
      if (typeof upload === 'function') {
        const script = upload(body);
        return reply(script.status, script.body);
      }
      return reply(201, { upload_id: UPLOAD_ID, mime_type: 'image/png', expires_in: 3600 });
    }
    if (route === '/api/generation/jobs' && options.method === 'POST') {
      submitted.push(body);
      const script = (submit || defaultSubmit)(body, submitted.length - 1);
      return reply(script.status, script.body);
    }
    const one = /^\/api\/generation\/jobs\/([0-9a-f-]{36})$/.exec(route);
    if (one && (!options.method || options.method === 'GET')) {
      const count = (polled.get(one[1]) || 0) + 1;
      polled.set(one[1], count);
      const script = (poll || defaultPoll)(one[1], count);
      return reply(script.status, script.body);
    }
    throw new Error('unexpected route: ' + route);
  };

  const context = vm.createContext({
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    crypto: { randomUUID },
    btoa,
    atob,
    console: { log() {}, warn() {} },
    fetch: fetchStub,
    PlatformClient,
    chrome: {
      cookies: { get: async () => { cookieReads.push(1); return state.cookie; } },
      storage: {
        local: {
          get: async (key) => {
            if (typeof key === 'string') return key in storage ? { [key]: storage[key] } : {};
            if (Array.isArray(key)) {
              const out = {};
              for (const one of key) if (one in storage) out[one] = storage[one];
              return out;
            }
            return { ...storage };
          },
          set: async (values) => { Object.assign(storage, JSON.parse(JSON.stringify(values))); },
          remove: async (key) => { for (const one of [].concat(key)) delete storage[one]; }
        }
      },
      runtime: { sendMessage: (message, callback) => { if (typeof callback === 'function') callback(); } }
    }
  });
  vm.runInContext(read('account_service_config.js'), context);
  context.SoutuiAccountOrigin = configured;
  if (globals) Object.assign(context, globals);
  vm.runInContext(read('server_ai_bridge.js'), context);
  return { context, PC: context.PlatformClient, requests, storage, submitted, polled, state, cookieReads };
}

const uploads = (requests) => requests.filter((entry) => entry.url === origin + '/api/generation/uploads');
const jobPosts = (requests) => requests.filter((entry) => entry.url === origin + '/api/generation/jobs' && entry.options.method === 'POST');
const jobGets = (requests) => requests.filter((entry) => /\/api\/generation\/jobs\/[0-9a-f-]{36}$/.test(entry.url));

test('legacy mode (blank origin) leaves PlatformClient untouched', () => {
  for (const configured of ['', 'http://account.example', 'https://account.example/path']) {
    const PC = { getToken: () => 'legacy-token', generate: () => 'legacy-task', getMe: () => ({}) };
    const context = vm.createContext({
      URL,
      crypto: { randomUUID },
      console: { log() {}, warn() {} },
      fetch: async () => { throw new Error('must not fetch'); },
      PlatformClient: PC,
      chrome: { cookies: { get: async () => ({ value: 'x' }) }, storage: { local: { get: async () => ({}), set: async () => {} } } }
    });
    vm.runInContext(read('account_service_config.js'), context);
    context.SoutuiAccountOrigin = configured;
    vm.runInContext(read('server_ai_bridge.js'), context);
    assert.equal(context.soutuiAccountOrigin(), '');
    assert.equal(context.PlatformClient.generate, PC.generate);
    assert.equal(context.PlatformClient.getToken, PC.getToken);
    assert.equal(context.PlatformClient.getMe, PC.getMe);
  }
});

test('image job uploads the reference once and reuses the upload id across polls', async () => {
  const { PC, requests } = boot({ poll: (id) => ({ status: 200, body: job({ id, state: 'running', pollAfterMs: 1200 }) }) });
  const taskId = await PC.generate(pngDataUrl, '', '浅灰背景', '', '', '123', null, false, false, null, false, 0, '', { single: true });
  assert.match(taskId, /^srv-[0-9a-z-]+$/);

  const sent = uploads(requests);
  assert.equal(sent.length, 1);
  assert.deepEqual(plain(sent[0].body), { mime_type: 'image/png', data_base64: pngBase64 });
  assert.equal(sent[0].options.credentials, 'omit');
  assert.equal(sent[0].options.redirect, 'error');

  const posts = jobPosts(requests);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.kind, 'image');
  assert.match(posts[0].body.request_id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
  assert.equal(posts[0].body.input.reference_upload_id, UPLOAD_ID);
  assert.equal(posts[0].body.input.aspect_ratio, '3:4');
  assert.ok(!posts[0].body.input.prompt.includes('base64'));
  assert.ok(!posts[0].body.input.prompt.includes(pngBase64));

  const first = await PC.getTaskOnce(taskId);
  assert.deepEqual(plain(first), { status: 'running', backendStatus: 'running', image_total: 1, done_total: 0 });
  const second = await PC.getTaskOnce(taskId);
  assert.equal(second.status, 'running');
  assert.equal(uploads(requests).length, 1, 'reference must not be re-uploaded while polling');
  assert.equal(jobPosts(requests).length, 1);
});

test('a group of images gets one idempotent job per slot with a shared upload', async () => {
  const { PC, requests } = boot({ poll: (id) => ({ status: 200, body: job({ id, state: 'running' }) }) });
  const taskId = await PC.generate(pngDataUrl, '', '', '', '', '123', { features: '纯棉', wearer: 'none' }, false, false,
    ['客厅', '公园', '幼儿园'], false, 0, '', { imagesPerGroup: 3 });

  assert.equal(uploads(requests).length, 1);
  const posts = jobPosts(requests);
  assert.equal(posts.length, 3);
  const ids = posts.map((entry) => entry.body.request_id);
  assert.equal(new Set(ids).size, 3);
  for (const entry of posts) assert.equal(entry.body.input.reference_upload_id, UPLOAD_ID);
  assert.equal(new Set(posts.map((entry) => entry.body.input.prompt)).size, 3, 'each slot gets its own composition');

  const running = await PC.getTaskOnce(taskId);
  assert.deepEqual(plain(running), { status: 'running', backendStatus: 'running', image_total: 3, done_total: 0 });
});

test('getTaskOnce keeps the patch contract for completed, partial and failed jobs', async () => {
  const completed = boot({
    submit: () => ({ status: 202, body: job() }),
    poll: (id) => ({ status: 200, body: job({ id, state: 'succeeded', result: { asset_id: 'a', mime_type: 'image/png', url: ASSET_PATH } }) })
  });
  const taskId = await completed.PC.generate(pngDataUrl, '', '', '', '', '123', null, false, false, null, false, 0, '', { single: true });
  const done = await completed.PC.getTaskOnce(taskId);
  assert.deepEqual(plain(done), {
    status: 'completed',
    imageKeys: [origin + ASSET_PATH],
    points_charged: 5,
    engineUsed: '',
    requestedEngine: '',
    partial: null
  });
  assert.equal(completed.PC.imageUrl(done.imageKeys[0]), done.imageKeys[0]);

  const failed = boot({
    poll: (id) => ({ status: 200, body: job({ id, state: 'failed', error: { code: 'MODEL_UPSTREAM_UNKNOWN', definitive: true } }) })
  });
  const failedTask = await failed.PC.generate(pngDataUrl, '', '', '', '', '123', null, false, false, null, false, 0, '', { single: true });
  assert.deepEqual(plain(await failed.PC.getTaskOnce(failedTask)), {
    status: 'failed',
    backendStatus: 'failed',
    err: '生成结果未取回，未扣点；请重新生成这一组'
  });

  const partial = boot({
    submit: (body, index) => index === 0
      ? { status: 202, body: job() }
      : { status: 402, body: { error: '可用积分不足' } },
    poll: (id) => ({ status: 200, body: job({ id, state: 'succeeded', result: { asset_id: 'a', mime_type: 'image/png', url: ASSET_PATH } }) })
  });
  const partialTask = await partial.PC.generate(pngDataUrl, '', '', '', '', '123', null, false, false, null, false, 0, '', { imagesPerGroup: 3 });
  const partialState = await partial.PC.getTaskOnce(partialTask);
  assert.equal(partialState.status, 'completed');
  assert.equal(partialState.imageKeys.length, 1);
  assert.deepEqual(plain(partialState.partial), {
    delivered: 1,
    expected: 3,
    notice: '本组应出 3 张，实际取回 1 张（点数不足，已停止后续生成）'
  });

  const unknown = await completed.PC.getTaskOnce('srv-missing');
  assert.deepEqual(plain(unknown), { status: 'failed', backendStatus: 'failed', err: '任务不存在或已过期，请重新生成' });
});

test('pollResult reports progress and returns signed keys', async () => {
  const progress = [];
  const results = [];
  const { PC } = boot({
    poll: (id, count) => count < 2
      ? { status: 200, body: job({ id, state: 'running', pollAfterMs: 900 }) }
      : { status: 200, body: job({ id, state: 'succeeded', result: { asset_id: 'a', mime_type: 'image/png', url: ASSET_PATH } }) }
  });
  const taskId = await PC.generate(pngDataUrl, '', '', '', '', '123', null, false, false, null, false, 0, '', { single: true });
  const keys = await PC.pollResult(taskId, '', {
    intervalMs: 10,
    timeoutMs: 5000,
    sleep: async () => {},
    onProgress: (attempt, seconds, phase) => progress.push([attempt, seconds, phase]),
    onResult: (value) => results.push(value)
  });
  assert.deepEqual(plain(keys), [origin + ASSET_PATH]);
  assert.deepEqual(progress.map(([, , phase]) => phase), ['running', 'done']);
  assert.deepEqual(plain(results), [{
    status: 'done',
    output_image_oss_keys: [origin + ASSET_PATH],
    output_urls: { 0: origin + ASSET_PATH },
    task_id: taskId,
    points_charged: 5
  }]);

  await assert.rejects(
    () => PC.pollResult('srv-missing', '', { sleep: async () => {} }),
    (error) => error.code === 'GEN_FAIL' && error.message === '任务不存在或已过期，请重新生成'
  );
});

test('insufficient points surface the recharge message and never post a second job', async () => {
  const { PC, requests } = boot({ submit: () => ({ status: 402, body: { error: '可用积分不足' } }) });
  await assert.rejects(
    () => PC.generate(pngDataUrl, '', '', '', '', '123', null, false, false, null, false, 0, '', { imagesPerGroup: 9 }),
    (error) => {
      assert.equal(error.code, 'INSUFFICIENT_POINTS');
      assert.equal(error.message, '点数不足，请到个人中心充值');
      return true;
    }
  );
  assert.equal(jobPosts(requests).length, 1, 'a rejected group must not keep submitting slots');
});

test('a review job ends the poll with the review message instead of hanging', async () => {
  const { PC } = boot({
    poll: (id) => ({ status: 200, body: job({ id, state: 'review', error: { code: 'MODEL_UPSTREAM_UNKNOWN', definitive: false } }) })
  });
  const taskId = await PC.generate(pngDataUrl, '', '', '', '', '123', null, false, false, null, false, 0, '', { single: true });
  assert.deepEqual(plain(await PC.getTaskOnce(taskId)), {
    status: 'failed',
    backendStatus: 'review',
    err: '结果待人工核对，点数暂未退还'
  });
  await assert.rejects(
    () => PC.pollResult(taskId, '', { sleep: async () => {} }),
    (error) => error.code === 'RESULT_UNVERIFIED' && error.message === '结果待人工核对，点数暂未退还'
  );
});

test('imageUrl passes absolute URLs through and absolutises account-relative paths', () => {
  const { PC } = boot();
  assert.equal(PC.imageUrl('https://cdn.example/a.png'), 'https://cdn.example/a.png');
  assert.equal(PC.imageUrl(pngDataUrl), pngDataUrl);
  assert.equal(PC.imageUrl('/api/generation/assets/x?t=1'), origin + '/api/generation/assets/x?t=1');
  assert.equal(PC.imageUrl(''), '');
  assert.equal(PC.imageUrl('opaque-key'), 'opaque-key');
});

test('text helpers keep the patch shapes and go through the server', async () => {
  const copy = {
    variants: [
      { title: '儿童宽松休闲裤', body: '侧袋加松紧腰头，跑跳不勒', topics: ['儿童休闲裤', '#宽松版型'] },
      { title: '儿童宽松休闲裤', body: '侧袋加松紧腰头，跑跳不勒', topics: '' }
    ],
    scenes: ['客厅', '公园'],
    product: { features: '纯棉', wearer: 'none', is_intimate: false }
  };
  const { PC, requests } = boot({
    submit: (body) => ({ status: 202, body: job({ kind: body.kind }) }),
    poll: (id) => ({ status: 200, body: job({ id, kind: 'chat', state: 'succeeded', result: { text: JSON.stringify(copy) } }) })
  });

  const scenes = await PC.genCopyScenes(pngDataUrl, '', true, false, '儿童休闲裤');
  assert.equal(scenes.httpStatus, 200);
  assert.equal(scenes.copies.length, 1, 'duplicate variants are collapsed');
  assert.deepEqual(plain(scenes.copies[0]), { title: '儿童宽松休闲裤', body: '侧袋加松紧腰头，跑跳不勒', topics: '#儿童休闲裤 #宽松版型' });
  assert.deepEqual(plain(scenes.scenes), ['客厅', '公园']);
  assert.deepEqual(plain(scenes.product), { features: '纯棉', wearer: 'none', is_intimate: false });
  assert.deepEqual(plain(await PC.genCopy(pngDataUrl, '', 'x')), plain(scenes.copies));
  assert.equal(jobPosts(requests).every((entry) => entry.body.kind === 'chat'), true);

  // A replay of an already-finished job comes back as `succeeded` straight from
  // the POST, which must be honoured without an extra poll.
  const polish = boot({
    submit: () => ({ status: 200, body: job({ kind: 'chat', state: 'succeeded', result: { text: '「模特转身展示背面细节」' } }) })
  });
  assert.deepEqual(plain(await polish.PC.polishPrompt('video', '模特转身展示背面', '')), { source: 'ai', word: '模特转身展示背面细节' });

  const split = boot({
    submit: () => ({ status: 200, body: job({ kind: 'chat', state: 'succeeded', result: { text: '```json\n{"scenes":["居家背景","自然光线"],"style":"居家自然风"}\n```' } }) })
  });
  assert.deepEqual(plain(await split.PC.splitScenes('居家背景，自然光线', '')), {
    scenes: ['居家背景', '自然光线'],
    style: '居家自然风',
    source: 'ai'
  });
});

test('getMe reports the server balance without inventing a key or a price', async () => {
  const { PC } = boot();
  assert.deepEqual(plain(await PC.getMe()), {
    balance: 120,
    buyer_show_grid4_points: 4,
    unlimited: true,
    price: 1,
    displayName: 'Demo',
    account: 'demo',
    videoPrices: null,
    refGroupPrice: 0,
    soutuiRefGroups: false,
    soutuiExtReplica: false,
    followOpsCopyPoints: 0,
    followOpsForceAiCopy: false
  });
});

test('a retried submission reuses the same request ids', async () => {
  const { PC, requests } = boot({ poll: (id) => ({ status: 200, body: job({ id, state: 'running' }) }) });
  const opts = { single: true, submissionNonce: 'a'.repeat(32) };
  await PC.generate(pngDataUrl, '', '', '', '', '123', null, false, false, null, false, 0, '', opts);
  await PC.generate(pngDataUrl, '', '', '', '', '123', null, false, false, null, false, 0, '', opts);
  const ids = jobPosts(requests).map((entry) => entry.body.request_id);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test('nothing on this path reads or exposes a provider key', async () => {
  const source = read('server_ai_bridge.js');
  assert.equal(/CFG\.KEY/.test(source), false);
  assert.equal(/sk-[A-Za-z0-9]{10,}/.test(source), false);
  assert.equal(/chat\/completions|images\/generations|images\/edits|v1beta|generateContent/.test(source), false);

  const { PC, requests } = boot({
    poll: (id) => ({ status: 200, body: job({ id, state: 'succeeded', result: { asset_id: 'a', mime_type: 'image/png', url: ASSET_PATH } }) })
  });
  assert.equal(await PC.getToken(), '');
  await PC.getMe();
  const taskId = await PC.generate(pngDataUrl, '', 'prompt', '', '', '123', null, false, false, null, false, 0, '', { single: true });
  await PC.getTaskOnce(taskId);
  assert.deepEqual(plain(requests.map((entry) => entry.url)), [
    origin + '/api/me',
    origin + '/api/generation/uploads',
    origin + '/api/generation/jobs',
    origin + '/api/generation/jobs/' + requests[3].url.split('/').pop()
  ]);
  for (const entry of requests) assert.ok(entry.url.startsWith(origin + '/api/'), entry.url);
  for (const entry of requests) {
    assert.equal(entry.options.credentials, 'omit');
    assert.equal(entry.options.redirect, 'error');
    assert.equal(entry.options.cache, 'no-store');
  }
});

test('the legacy upstream self-test is neutralised', async () => {
  const { context } = boot({ globals: { __localAiTest: () => 'would-call-upstream-with-the-owner-key' } });
  await assert.rejects(() => context.__localAiTest(), (error) => error.code === 'LEGACY_DISABLED');
});

test('a task survives a worker restart because only opaque ids are persisted', async () => {
  const { context, PC, requests, storage } = boot({
    poll: (id) => ({ status: 200, body: job({ id, state: 'succeeded', result: { asset_id: 'a', mime_type: 'image/png', url: ASSET_PATH } }) })
  });
  const taskId = await PC.generate(pngDataUrl, '', '提示词', '', '', '123', null, false, false, null, false, 0, '', { single: true });
  const saved = storage['serverAiTask.' + taskId];
  assert.ok(saved, 'a task record is persisted');
  assert.deepEqual(Object.keys(saved.jobs[0]).sort(), ['idx', 'jobId', 'requestId']);
  assert.equal(JSON.stringify(storage).includes('提示词'), false, 'prompts are never persisted');

  // Re-running the bridge is what a fresh service worker looks like: empty memory,
  // same storage. The task must still be pollable.
  vm.runInContext(read('server_ai_bridge.js'), context);
  const done = await context.PlatformClient.getTaskOnce(taskId);
  assert.equal(done.status, 'completed');
  assert.deepEqual(plain(done.imageKeys), [origin + ASSET_PATH]);
  assert.equal(jobPosts(requests).length, 1, 'a restart must not re-submit (and re-charge) the job');
});

test('a token stored by the in-panel sign-in wins over the cookie', async () => {
  const storedToken = 'S'.repeat(43);
  const { PC, requests, storage, cookieReads } = boot({ stored: { soutuiAccountSession: storedToken } });
  const me = await PC.getMe();
  assert.equal(me.account, 'demo');
  assert.equal(me.balance, 120);
  assert.deepEqual(cookieReads, [], 'the cookie is not consulted while a token is stored');
  assert.deepEqual(plain(requests[0].options.headers), { Authorization: 'Bearer ' + storedToken });
  assert.equal(storage.soutuiAccountSession, storedToken);

  // A 401 means that stored token is dead: drop it so the next call falls back.
  const expired = boot({
    stored: { soutuiAccountSession: storedToken },
    me: () => ({ status: 401, body: { error: 'unauthorized' } })
  });
  await assert.rejects(() => expired.PC.getMe(), (error) => error.code === 'NO_TOKEN');
  assert.equal('soutuiAccountSession' in expired.storage, false);
});

test('a lost session is reported but does not poison the task', async () => {
  const { PC, state, requests } = boot({
    poll: (id) => ({ status: 200, body: job({ id, state: 'succeeded', result: { asset_id: 'a', mime_type: 'image/png', url: ASSET_PATH } }) })
  });
  const taskId = await PC.generate(pngDataUrl, '', '', '', '', '123', null, false, false, null, false, 0, '', { single: true });
  state.cookie = null;
  assert.deepEqual(plain(await PC.getTaskOnce(taskId)), {
    status: 'failed',
    backendStatus: 'failed',
    err: '登录已过期，请到个人中心重新登录'
  });
  assert.equal(jobPosts(requests).length, 1, 'no job is created while signed out');
  state.cookie = { value: 'test-session' };
  const recovered = await PC.getTaskOnce(taskId);
  assert.equal(recovered.status, 'completed', 'the same task still resolves after signing back in');
  assert.deepEqual(plain(recovered.imageKeys), [origin + ASSET_PATH]);
});



/* ------------------------- 视频：按秒计价、带首帧 ------------------------- */

const videoPoll = (id) => ({ status: 200, body: job({ id, kind: 'video', points: 10, state: 'succeeded',
  result: { asset_id: 'a', mime_type: 'video/mp4', url: '/api/generation/assets/v.mp4?t=1.sig' } }) });

test('videoGenerate bills per second and sends the first frame as an upload id', async () => {
  const { PC, requests } = boot({ poll: videoPoll });
  const taskId = await PC.videoGenerate(pngDataUrl, '', { prompt: '在客厅里转圈', ratio: '9:16', duration: 10, erase: true, aiAction: false });
  assert.match(taskId, /^srv-[0-9a-z-]+$/);

  const posts = jobPosts(requests);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.kind, 'video');
  assert.equal(posts[0].body.input.duration_seconds, 10);
  assert.equal(posts[0].body.input.aspect_ratio, '9:16');
  assert.equal(posts[0].body.input.reference_upload_id, UPLOAD_ID);
  assert.ok(!posts[0].body.input.prompt.includes(pngBase64), 'prompt must not carry image bytes');

  let seen = null;
  const keys = await PC.pollResult(taskId, '', { intervalMs: 1, onResult: (payload) => { seen = payload; } });
  assert.deepEqual(plain(keys), [origin + '/api/generation/assets/v.mp4?t=1.sig']);
  assert.equal(seen.points_charged, 10);
  assert.equal(seen.output_urls['0'], keys[0]);
});

test('videoGenerate refuses a duration the catalog cannot price', async () => {
  const { PC, requests } = boot({ poll: videoPoll });
  await assert.rejects(() => PC.videoGenerate('', '', { prompt: 'x', duration: 7 }), { code: 'VIDEO_CONFIG_UNAVAILABLE' });
  assert.equal(jobPosts(requests).length, 0, 'must not submit a job it cannot price');
});

test('video catalog mirrors the points the server would charge per second', async () => {
  const { PC } = boot();
  const catalog = await PC.getVideoCatalog();
  assert.deepEqual(plain(catalog.engines[0].durations), [5, 6, 10, 15]);
  assert.equal(catalog.engines[0].points_per_second, 10);
  assert.equal(catalog.engines[0].yuan_per_second, '0.10');

  const off = boot({ capabilities: { demo: false, kinds: { video: { enabled: false, points: 10, unit: '秒', yuan: '0.10' } } } });
  const empty = await off.PC.getVideoCatalog();
  assert.deepEqual(plain(empty.engines), []);
  assert.equal(empty.disabled, true);
});

/* ------------------------- 白底图 / 场景图 ------------------------- */

test('white background needs the product photo and asks for a square crop', async () => {
  const { PC, requests } = boot();
  await assert.rejects(() => PC.generateWhitebg('', ''), { code: 'REF_FORMAT' });
  assert.equal(jobPosts(requests).length, 0);

  const taskId = await PC.generateWhitebg(pngDataUrl, '', 'channel', '123');
  assert.match(taskId, /^srv-[0-9a-z-]+$/);
  const post = jobPosts(requests)[0];
  assert.equal(post.body.kind, 'image');
  assert.equal(post.body.input.aspect_ratio, '1:1');
  assert.equal(post.body.input.reference_upload_id, UPLOAD_ID);
  assert.ok(post.body.input.prompt.includes('白底'));
});

test('scene image falls back to prompt-only when the photo cannot be uploaded', async () => {
  const { PC, requests } = boot({ submit: () => ({ status: 202, body: job({ kind: 'image' }) }) });
  const taskId = await PC.generateSceneImage('https://cdn.example.invalid/404.png', '');
  assert.match(taskId, /^srv-[0-9a-z-]+$/);
  assert.equal(uploads(requests).length, 0, 'photo fetch fails before any upload');
  const post = jobPosts(requests)[0];
  assert.equal(post.body.input.reference_upload_id, undefined, 'a failed upload must not block generation');
  assert.equal(post.body.input.aspect_ratio, '3:4');
});

/* ------------------------- 跟单文案 ------------------------- */

test('followOpsCopy turns titles into copy through one chat job', async () => {
  const body = JSON.stringify({ copies: [{ title: 'A', body: '很柔软' }, { title: 'B', body: '不起球' }] });
  const { PC, requests } = boot({ poll: (id) => ({ status: 200, body: job({ id, kind: 'chat', points: 1, state: 'succeeded', result: { text: body } }) }) });
  const result = await PC.followOpsCopy('', '小红书', ['A', 'B']);
  assert.deepEqual(plain(result.copies), [{ title: 'A', body: '很柔软' }, { title: 'B', body: '不起球' }]);
  assert.deepEqual(plain(result.texts), ['很柔软', '不起球']);
  const post = jobPosts(requests)[0];
  assert.equal(post.body.kind, 'chat');
  assert.ok(post.body.input.prompt.includes('A / B'));
});


test('the nine-grid button becomes one nine-image group', async () => {
  const { PC, requests } = boot();
  const result = await PC.generateNineForProduct({ mainImageBlob: pngDataUrl, token: '', extraPrompt: '浅灰背景', itemId: '123', intervalMs: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.imageKeys.length, 9);
  assert.equal(result.points, 45);
  const posts = jobPosts(requests);
  assert.equal(posts.length, 9);
  assert.ok(posts.every((post) => post.body.kind === 'image' && post.body.input.reference_upload_id === UPLOAD_ID));
  assert.equal(uploads(requests).length, 1, 'the product photo is uploaded once for the whole group');
});


/* ------------------------------ 买家秀 ------------------------------ */

test('buyer show plans one script per set and refuses a short plan', async () => {
  const plan = JSON.stringify({ scenes: ['客厅自然光，宝宝穿睡衣搭积木', '卧室暖光，宝宝趴着翻绘本'] });
  const ok = boot({ poll: (id) => ({ status: 200, body: job({ id, kind: 'chat', points: 1, state: 'succeeded', result: { text: plan } }) }) });
  const result = await ok.PC.buyerShowScenePlan({ count: 2, prompts: ['客厅', '卧室'] }, '');
  assert.equal(result.scenes.length, 2);
  assert.ok(result.scenes[0].includes('客厅'));

  const short = boot({ poll: (id) => ({ status: 200, body: job({ id, kind: 'chat', points: 1, state: 'succeeded', result: { text: plan } }) }) });
  await assert.rejects(() => short.PC.buyerShowScenePlan({ count: 3 }, ''), { code: 'EMPTY_RESULT' });
});

test('buyer show grid4 submits four cells as one task and quotes the unit price', async () => {
  const { PC, requests } = boot();
  const created = await PC.buyerShowGrid4({ image_oss_key: pngDataUrl, scene: '客厅自然光', aspect_ratio: '3:4', product_features: '纯棉' }, '');
  assert.match(created.task_id, /^srv-[0-9a-z-]+$/);
  assert.equal(created.set_id, created.task_id);
  assert.equal(created.unit_points, 5);

  const posts = jobPosts(requests);
  assert.equal(posts.length, 4);
  assert.ok(posts.every((post) => post.body.kind === 'image' && post.body.input.aspect_ratio === '3:4'));
  assert.ok(posts[0].body.input.prompt.includes('左上'));
  assert.ok(posts[3].body.input.prompt.includes('右下'));
  assert.ok(posts.every((post) => post.body.input.reference_upload_id === UPLOAD_ID));
  assert.equal(uploads(requests).length, 1);

  const done = await PC.getTaskOnce(created.task_id);
  assert.equal(done.status, 'completed');
  assert.equal(done.imageKeys.length, 4);
  assert.equal(done.points_charged, 20);
});


/* -------------------- 旧平台上报与不可用入口 -------------------- */

test('reporting calls the account server does not implement resolve quietly', async () => {
  const { PC, requests } = boot();
  assert.deepEqual(plain(await PC.guangheEvent()), { ok: true });
  assert.deepEqual(plain(await PC.dashboardSummary()), { ok: true });
  assert.deepEqual(plain((await PC.soutuiReportDays()).days), []);
  assert.deepEqual(plain((await PC.guangheToday()).items), []);
  assert.deepEqual(plain(await PC.publishReport()), { ok: true });
  // Nothing was sent anywhere: these are local no-ops.
  assert.equal(requests.length, 0);
});

test('the hidden reference upload says so instead of failing on the network', async () => {
  const { PC } = boot();
  await assert.rejects(() => PC.uploadF88Reference(new Blob([new Uint8Array([137, 80, 78, 71])]), ''), {
    code: 'FEATURE_OFF',
    message: /参考图上传暂未开放/
  });
});


/* ---------------- 服务端的两个硬上限：4096 字节信封 + 可诊断的 413 ---------------- */

test('a long copy prompt is squeezed into the 4096-byte job envelope', async () => {
  const text = JSON.stringify({ variants: [{ title: 'A', body: '很柔软', topics: '#棉' }], scenes: ['客厅'] });
  const { PC, requests } = boot({ poll: (id) => ({ status: 200, body: job({ id, kind: 'chat', points: 1, state: 'succeeded', result: { text } }) }) });
  // 3600 个汉字 ≈ 10.8KB：远超过服务端 4096 字节的信封上限。
  const long = '这是一段很长的拍摄现场描述'.repeat(360);
  const result = await PC.polishPrompt('image', long, '');
  assert.equal(result.source, 'ai');
  const post = jobPosts(requests)[0];
  assert.equal(post.body.kind, 'chat');
  const envelope = Buffer.byteLength(JSON.stringify(post.body), 'utf8');
  assert.ok(envelope <= 4096, 'envelope must fit the server limit, got ' + envelope + ' bytes');
  assert.ok(post.body.input.prompt.length < long.length, 'the prompt was cut down to fit');
  assert.ok(post.body.input.prompt.startsWith('把下面这句'), 'the instruction survives, the tail is trimmed');
});

test('413 on a text submission blames the prompt, never the photo', async () => {
  const { PC } = boot({ submit: () => ({ status: 413, body: { error: '请求过长' } }) });
  await assert.rejects(() => PC.genCopyScenes('', '', false, false, '儿童休闲裤'), (error) => {
    assert.equal(error.code, 'PROMPT_TOO_LONG');
    assert.equal(/参考图/.test(error.message), false, 'no talk of a reference photo when there is none');
    return true;
  });
});

test('413 / 415 on the upload still blame the photo, because that is what was sent', async () => {
  const tooBig = boot({ upload: () => ({ status: 413, body: { error: '参考图超过 6MB' } }) });
  await assert.rejects(() => tooBig.PC.generate(pngDataUrl, '', '', '', '', '1', null, false, false, null, false, 0, '', { single: true }), {
    code: 'REF_TOO_LARGE',
    message: /参考图超过 6MB/
  });

  const badFormat = boot({ upload: () => ({ status: 415, body: { error: '参考图格式不支持' } }) });
  await assert.rejects(() => badFormat.PC.generate(pngDataUrl, '', '', '', '', '1', null, false, false, null, false, 0, '', { single: true }), {
    code: 'REF_FORMAT'
  });
  // 一张都不许建：用户改完图再来，别先扣一轮点数。
  assert.equal(jobPosts(badFormat.requests).length, 0);
});


/* ---------------- 素材中心两个 *ForProduct 入口必须也走服务端 ---------------- */

test('scene image for a product goes through the account server, not the old platform', async () => {
  const { PC, requests } = boot();
  const result = await PC.generateSceneForProduct({ mainImageBlob: pngDataUrl, token: '', itemId: '123', intervalMs: 1 });
  assert.equal(result.ok, true);
  assert.match(result.taskId, /^srv-/);
  assert.equal(result.imageKeys.length, 1);
  assert.equal(result.points, 5);
  assert.equal(uploads(requests).length, 1);
  const post = jobPosts(requests)[0];
  assert.equal(post.body.kind, 'image');
  assert.equal(post.body.input.reference_upload_id, UPLOAD_ID);
  assert.ok(post.body.input.prompt.includes('场景'));
});

test('white background for a product keeps the legacy result shape', async () => {
  const { PC, requests } = boot();
  const result = await PC.generateWhitebgForProduct({ mainImageBlob: pngDataUrl, token: '', mode: 'channel', itemId: '123', intervalMs: 1 });
  assert.equal(result.ok, true);
  assert.match(result.taskId, /^srv-/);
  assert.equal(result.imageKeys.length, 1);
  // outputUrls 是可直接取图的绝对地址（签名直链 + 账号服务源）。
  assert.deepEqual(plain(result.outputUrls), { 0: origin + ASSET_PATH });
  const post = jobPosts(requests)[0];
  assert.equal(post.body.input.aspect_ratio, '1:1');
  assert.ok(post.body.input.prompt.includes('白底'));
});

test('a failed *ForProduct run resolves to {ok:false} instead of throwing at the caller', async () => {
  const scene = boot({ submit: () => ({ status: 402, body: { error: '点数不足' } }) });
  const sceneResult = await scene.PC.generateSceneForProduct({ mainImageBlob: pngDataUrl, token: '', itemId: '123', intervalMs: 1 });
  assert.equal(sceneResult.ok, false);
  assert.equal(sceneResult.code, 'INSUFFICIENT_POINTS');

  const white = boot({ submit: () => ({ status: 402, body: { error: '点数不足' } }) });
  const whiteResult = await white.PC.generateWhitebgForProduct({ mainImageBlob: pngDataUrl, token: '', itemId: '123', intervalMs: 1 });
  assert.equal(whiteResult.ok, false);
  assert.equal(whiteResult.code, 'INSUFFICIENT_POINTS');
  // 任务根本没建起来，就不能报成「结果待确认」。
  assert.notEqual(whiteResult.code, 'WHITEBG_RESULT_UNCONFIRMED');
});


/* ---------------- 文案：免费档抖一次就自动重发，收费档绝不重发 ---------------- */

const FREE_CHAT = { kinds: {
  chat: { enabled: true, points: 0, unit: '次', yuan: '0' },
  image: { enabled: true, points: 5, unit: '张', yuan: '0.05' },
  video: { enabled: false, points: null, unit: '秒', yuan: null }
} };

const copyText = JSON.stringify({ variants: [{ title: 'A', body: '很柔软', topics: '#棉' }], scenes: ['客厅'] });

test('a free copy job that lands in review is retried once instead of failing the flow', async () => {
  const { PC, requests } = boot({
    capabilities: FREE_CHAT,
    submit: (body, index) => (index === 0 ? { status: 202, body: job({ kind: 'chat', points: 0, state: 'review' }) } : { status: 202, body: job({ kind: 'chat', points: 0 }) }),
    poll: (id) => ({ status: 200, body: job({ id, kind: 'chat', points: 0, state: 'succeeded', result: { text: copyText } }) })
  });
  const result = await PC.genCopyScenes('', '', false, false, '儿童休闲裤');
  assert.equal(result.copies.length, 1);
  const posts = jobPosts(requests);
  assert.equal(posts.length, 2, 'one retry, not a loop');
  assert.notEqual(posts[0].body.request_id, posts[1].body.request_id, 'a retry is a new job, not a replay of a parked one');
});

test('a paid copy job is never retried: that would charge the user twice', async () => {
  const { PC, requests } = boot({
    capabilities: CAPS,
    submit: () => ({ status: 202, body: job({ kind: 'chat', points: 1, state: 'review' }) })
  });
  await assert.rejects(() => PC.genCopyScenes('', '', false, false, '儿童休闲裤'), (error) => {
    assert.equal(error.code, 'RESULT_UNVERIFIED');
    assert.equal(error.message, '结果待人工核对，点数暂未退还');
    return true;
  });
  assert.equal(jobPosts(requests).length, 1);
});

test('a review on a free capability does not claim points are held', async () => {
  const { PC } = boot({
    capabilities: FREE_CHAT,
    submit: () => ({ status: 202, body: job({ kind: 'chat', points: 0, state: 'review' }) })
  });
  await assert.rejects(() => PC.genCopyScenes('', '', false, false, '儿童休闲裤'), (error) => {
    assert.equal(error.code, 'RESULT_UNVERIFIED');
    assert.match(error.message, /未扣点/);
    assert.equal(/点数暂未退还/.test(error.message), false);
    return true;
  });
});


