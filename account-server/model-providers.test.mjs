import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { loadModelProviders, normalizeModelInput } from './model-providers.mjs';

const id = 'request-1';
const secret = 'fake-secret-never-released';
const prompt = { prompt: 'Generate a sample' };
function envFor(kind) {
  const prefix = `MODEL_${kind.toUpperCase()}_`;
  return Object.fromEntries(Object.entries({
    PROTOCOL: kind === 'chat' ? 'openai-chat' : 'trusted-media-v1',
    URL: `https://model.example.invalid/${kind}`, API_KEY: secret, MODEL: `test/${kind}`,
    POINTS: '3', TIMEOUT_MS: '1000'
  }).map(([key, value]) => [prefix + key, value]));
}
function fixture(kind, reply, env = {}) {
  const calls = [];
  const adapters = loadModelProviders({ ...envFor(kind), ...env }, { fetchImpl: async (url, options) => {
    // openai-images-edit sends multipart/form-data; every other protocol sends JSON.
    calls.push({ url, ...options, data: typeof options.body === 'string' ? JSON.parse(options.body) : options.body });
    return reply(options);
  } });
  return { ...adapters[kind], calls };
}
const imagesEnv = { MODEL_IMAGE_PROTOCOL: 'openai-images' };
const imagesFixture = (reply, env = {}) => fixture('image', reply, { ...imagesEnv, ...env });
const editEnv = { MODEL_IMAGE_PROTOCOL: 'openai-images-edit' };
const editFixture = (reply, env = {}) => fixture('image', reply, { ...editEnv, ...env });
const chatReply = content => Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], internal: secret });
const trustedReply = (kind, extra) => Response.json({ request_id: id, status: 'completed', asset_id: 'asset-1',
  mime_type: kind === 'image' ? 'image/png' : 'video/mp4', upstream_url: `https://blob.example.invalid/?key=${secret}`, ...extra });
const isUncertain = err => err.code === 'MODEL_UPSTREAM_UNKNOWN' && err.definitive === false && err.status === 502 &&
  !String(err.stack).includes(secret) && !('cause' in err);
const isRejected = err => err.code === 'MODEL_UPSTREAM_REJECTED' && err.definitive === true && err.status === 502 &&
  !String(err.stack).includes(secret) && !('cause' in err);

const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')]);
const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
const webpBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 webp-body')]);
const imageReply = (bytes, extra) => Response.json({ created: 1, data: [{ b64_json: bytes.toString('base64'), ...extra }] });
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test('registry only opts in via protocol; loading alone does not call a transport', () => {
  const neverFetch = () => assert.fail('unexpected fetch');
  assert.deepEqual(loadModelProviders({}, { fetchImpl: neverFetch }), {});
  assert.deepEqual(loadModelProviders({ ...envFor('image'), MODEL_IMAGE_PROTOCOL: 'disabled' }, { fetchImpl: neverFetch }), {});
  const registry = loadModelProviders({ ...envFor('chat'), ...envFor('image'), ...envFor('video') }, { fetchImpl: neverFetch });
  assert.deepEqual(Object.keys(registry), ['chat', 'image', 'video']);
  assert.equal(registry.video.points, 3);
  assert(Object.isFrozen(registry) && Object.isFrozen(registry.chat));
});

test('openai-images is an image-only protocol and both image protocols still load', () => {
  const neverFetch = () => assert.fail('unexpected fetch');
  assert.deepEqual(Object.keys(loadModelProviders({ ...envFor('image'), ...imagesEnv }, { fetchImpl: neverFetch })), ['image']);
  assert.deepEqual(Object.keys(loadModelProviders({ ...envFor('image'), MODEL_IMAGE_PROTOCOL: 'trusted-media-v1' },
    { fetchImpl: neverFetch })), ['image']);
  assert.deepEqual(Object.keys(loadModelProviders({ ...envFor('image'), ...editEnv }, { fetchImpl: neverFetch })), ['image']);
  // Chat and video stay single-protocol; a protocol from another kind is not accepted.
  for (const [kind, protocol] of [['chat', 'openai-images'], ['chat', 'openai-images-edit'], ['chat', 'trusted-media-v1'],
    ['video', 'openai-images'], ['video', 'openai-images-edit'], ['video', 'openai-chat'], ['image', 'openai-chat'],
    ['image', 'openai-images-v2'], ['image', 'openai-images-edit-v2'], ['image', secret]]) {
    const name = `MODEL_${kind.toUpperCase()}_PROTOCOL`;
    assert.throws(() => loadModelProviders({ ...envFor(kind), [name]: protocol }, { fetchImpl: neverFetch }),
      err => err.message === `Invalid model provider configuration: ${name}`);
  }
});

test('enabled invalid config fails closed without exposing URL, secrets or values', () => {
  const invalidUrls = [undefined, 'http://model.example.invalid', `https://${secret}@model.example.invalid`,
    'https://@model.example.invalid', `https://model.example.invalid/?key=${secret}`, 'https://model.example.invalid/?',
    'https://model.example.invalid/#', 'https://model.example.invalid\\path', 'https:///model.example.invalid',
    'https://model.example.invalid/\npath'];
  for (const [name, value] of [...invalidUrls.map(url => ['URL', url]), ['API_KEY', `${secret}\n`], ['MODEL', ''],
    ['POINTS', '-1'], ['POINTS', '1000001'], ['POINTS', '1.5'], ['TIMEOUT_MS', '99'], ['TIMEOUT_MS', '120001'],
    ['PROTOCOL', secret]]) {
    assert.throws(() => loadModelProviders({ ...envFor('chat'), [`MODEL_CHAT_${name}`]: value }), err =>
      err.message === `Invalid model provider configuration: MODEL_CHAT_${name}`);
  }
  // 0 点是「免费」，要能正常加载。
  assert.equal(loadModelProviders({ ...envFor('chat'), MODEL_CHAT_POINTS: '0' }, { fetchImpl: neverFetch }).chat.points, 0);
});

test('bounded schema rejects URLs as parameters, credentials, metadata and out-of-range values before POST', async () => {
  const adapter = fixture('video', () => assert.fail('unexpected POST'));
  assert.deepEqual(normalizeModelInput('video', { prompt: '  Hello\r\nworld ', aspect_ratio: '9:16', duration_seconds: 15 }),
    { prompt: 'Hello\nworld', aspect_ratio: '9:16', duration_seconds: 15 });
  const invalid = [undefined, [], null, { prompt: '  ' }, { prompt: '🧵'.repeat(513) }, { prompt: 'a\x00b' },
    { ...prompt, url: 'https://example.invalid' }, { ...prompt, api_key: secret }, { ...prompt, model: 'no' },
    { ...prompt, headers: {} }, { ...prompt, aspect_ratio: '2:1' }, { ...prompt, duration_seconds: '5' },
    { ...prompt, duration_seconds: 16 }, Object.create(prompt), { get prompt() { throw new Error(secret); } }];
  for (const input of invalid) {
    await assert.rejects(adapter.run(input, { id }), { code: 'MODEL_INPUT_INVALID', status: 400, definitive: true });
  }
  await assert.rejects(adapter.run(prompt, { id: 'bad\r\nheader' }), { code: 'MODEL_INPUT_INVALID', definitive: true });
  await assert.rejects(adapter.run(prompt, { get id() { throw new Error(secret); } }), { code: 'MODEL_INPUT_INVALID', definitive: true });
  assert.equal(adapter.calls.length, 0);
  assert.throws(() => normalizeModelInput('image', { ...prompt, duration_seconds: 2 }), { code: 'MODEL_INPUT_INVALID' });
  assert.throws(() => normalizeModelInput('constructor', prompt), { code: 'MODEL_INPUT_INVALID' });
});

test('chat makes one exact HTTPS POST and returns normalized plain text only', async () => {
  const adapter = fixture('chat', () => chatReply('  sample\r\nreply  '));
  assert.deepEqual(await adapter.run(prompt, { id }), { text: 'sample\nreply' });
  const [call] = adapter.calls;
  assert.equal(adapter.calls.length, 1);
  assert.equal(call.url, 'https://model.example.invalid/chat');
  assert.equal(call.method, 'POST');
  assert.equal(call.redirect, 'error');
  assert.equal(call.credentials, 'omit');
  assert.equal(call.headers.Authorization, `Bearer ${secret}`);
  assert.equal(call.headers['X-Request-Id'], id);
  assert.deepEqual(call.data, { model: 'test/chat', messages: [{ role: 'user', content: prompt.prompt }],
    stream: false, n: 1, max_tokens: 4096 });
  // 推理型模型靠这份额度说话：里头的 reasoning 也算在 max_tokens 里，
  // 1024 会让上游 200 返回空正文（finish_reason=length）。所以对话默认给 4096，
  // 并且允许按能力覆盖。
  const tight = fixture('chat', () => chatReply('ok'), { MODEL_CHAT_MAX_TOKENS: '8192' });
  await tight.run(prompt, { id });
  assert.equal(tight.calls[0].data.max_tokens, 8192);
});

test('trusted media uses request-correlated results and exposes only opaque assets', async () => {
  for (const kind of ['image', 'video']) {
    const adapter = fixture(kind, () => trustedReply(kind));
    const input = { ...prompt, aspect_ratio: '1:1', ...(kind === 'video' ? { duration_seconds: 4 } : {}) };
    const result = await adapter.run(input, { id });
    assert.deepEqual(result, { asset_id: 'asset-1', mime_type: kind === 'image' ? 'image/png' : 'video/mp4' });
    // The bridge never returns bytes; the inline-image contract stays image-only.
    assert.equal(Object.hasOwn(result, 'data'), false);
    assert.deepEqual(adapter.calls[0].data, { request_id: id, kind, model: `test/${kind}`, input });
    assert.equal(adapter.calls.length, 1);
  }
});

test('only confirmed structured rejection is definitive, and response details are redacted', async () => {
  const chat = fixture('chat', () => Response.json({ error: { type: 'invalid_request_error', code: 'invalid_api_key', message: secret } }, { status: 401 }));
  const media = fixture('image', () => Response.json({ request_id: id, status: 'rejected', execution: 'not_started', detail: secret }, { status: 422 }));
  for (const adapter of [chat, media]) {
    await assert.rejects(adapter.run(prompt, { id }), isRejected);
    assert.equal(adapter.calls.length, 1);
  }
});

test('ambiguous status, network, malformed and unsafe outputs are redacted; no POST retries', async () => {
  const cases = [
    ['chat', () => { throw Object.assign(new Error(secret), { definitive: true }); }],
    ['chat', () => new Response('', { status: 307, headers: { Location: 'https://other.example.invalid' } })],
    ['chat', () => Object.assign(new Response(''), { fake: true })],
    ['chat', () => Response.json({ error: secret }, { status: 400 })],
    ['chat', () => Response.json({ error: secret }, { status: 429 })],
    ['chat', () => Response.json({ error: { type: 'invalid_request_error', code: 'invalid_api_key' } }, { status: 503 })],
    ['chat', () => new Response('{broken', { headers: { 'Content-Type': 'application/json' } })],
    ['chat', () => chatReply(secret)],
    ['chat', () => chatReply('x'.repeat(16_385))],
    ['chat', () => Response.json({ choices: [{ message: { role: 'assistant', content: 'tool', tool_calls: [{}] }, finish_reason: 'stop' }] })],
    ['image', () => trustedReply('image', { request_id: 'another-request' })],
    ['image', () => trustedReply('image', { asset_id: 'https://example.invalid/path' })],
    ['image', () => trustedReply('image', { mime_type: 'image/svg+xml' })],
    ['image', () => Response.json({ request_id: 'other', status: 'rejected', execution: 'not_started' }, { status: 422 })],
    ['image', () => Response.json({ request_id: id, status: 'rejected', execution: 'started' }, { status: 422 })],
    ['video', () => Response.json({ request_id: id, status: 'accepted' }, { status: 202 })]
  ];
  for (const [kind, reply] of cases) {
    const adapter = fixture(kind, reply);
    await assert.rejects(adapter.run(prompt, { id }), isUncertain);
    assert.equal(adapter.calls.length, 1);
  }
});

test('wire limit bounds both declared and streamed JSON response sizes', async () => {
  let cancelled = false;
  const oversized = fixture('chat', () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(65_537)); }, cancel() { cancelled = true; }
  }), { headers: { 'Content-Type': 'application/json' } }));
  await assert.rejects(oversized.run(prompt, { id }), isUncertain);
  assert.equal(cancelled, true);
  const declared = fixture('chat', () => new Response('{}', { headers: {
    'Content-Type': 'application/json', 'Content-Length': '65537'
  } }));
  await assert.rejects(declared.run(prompt, { id }), isUncertain);
});

test('timeout is ambiguous during fetch and body read and aborts the request', async () => {
  for (const reply of [() => new Promise(() => {}), () => new Response(new ReadableStream({}), {
    headers: { 'Content-Type': 'application/json' }
  })]) {
    const adapter = fixture('chat', reply, { MODEL_CHAT_TIMEOUT_MS: '100' });
    await assert.rejects(adapter.run(prompt, { id }), { code: 'MODEL_UPSTREAM_TIMEOUT', status: 504, definitive: false });
    assert.equal(adapter.calls.length, 1);
    assert.equal(adapter.calls[0].signal.aborted, true);
  }
});

test('openai-images posts the documented body and maps aspect_ratio to size', async () => {
  const sizes = [[undefined, '1024x1024'], ['1:1', '1024x1024'], ['4:3', '1024x768'], ['3:4', '768x1024'],
    ['16:9', '1280x720'], ['9:16', '720x1280']];
  for (const [aspect, size] of sizes) {
    const adapter = imagesFixture(() => imageReply(pngBytes));
    const input = aspect === undefined ? { ...prompt } : { ...prompt, aspect_ratio: aspect };
    await adapter.run(input, { id });
    assert.equal(adapter.calls.length, 1);
    const [call] = adapter.calls;
    assert.equal(call.url, 'https://model.example.invalid/image');
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.headers.Authorization, `Bearer ${secret}`);
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.deepEqual(call.data, { model: 'test/image', prompt: prompt.prompt, n: 1, size, response_format: 'b64_json' });
  }
});

test('openai-images detects PNG/JPEG/WebP, returns fresh opaque ids and non-enumerable bytes', async () => {
  const seen = new Set();
  for (const [bytes, mime] of [[pngBytes, 'image/png'], [jpegBytes, 'image/jpeg'], [webpBytes, 'image/webp']]) {
    // Upstream extras (including an echoing prompt) must not leak into the reply object.
    const adapter = imagesFixture(() => imageReply(bytes, { revised_prompt: secret }));
    const result = await adapter.run(prompt, { id });
    assert.deepEqual(result, { asset_id: result.asset_id, mime_type: mime });
    assert.match(result.asset_id, uuidPattern);
    assert.equal(seen.has(result.asset_id), false);
    seen.add(result.asset_id);
    const descriptor = Object.getOwnPropertyDescriptor(result, 'data');
    assert.ok(descriptor, 'bytes must be exposed on the `data` field');
    assert.equal(descriptor.enumerable, false);
    assert(Buffer.isBuffer(descriptor.value));
    assert.deepEqual(descriptor.value, bytes);
    const serialized = JSON.stringify(result);
    assert.equal(serialized, JSON.stringify({ asset_id: result.asset_id, mime_type: mime }));
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(bytes.toString('base64')), false);
    assert.equal(adapter.calls.length, 1);
  }
});

test('openai-images never dereferences a URL: url-only or url+b64 replies are ambiguous', async () => {
  const replies = [
    () => Response.json({ data: [{ url: `https://blob.example.invalid/x?key=${secret}` }] }),
    () => Response.json({ data: [{ url: 'https://blob.example.invalid/x' }] }),
    () => Response.json({ data: [{ url: 'https://blob.example.invalid/x', b64_json: pngBytes.toString('base64') }] }),
    () => Response.json({ data: [{ revised_prompt: 'no payload' }] }),
    () => Response.json({ data: [] }),
    () => Response.json({ data: [imageReplyBody(pngBytes), imageReplyBody(pngBytes)] }),
    () => Response.json({ data: { b64_json: pngBytes.toString('base64') } }),
    () => Response.json({ error: { message: secret }, data: [{ b64_json: pngBytes.toString('base64') }] }),
    () => Response.json({ result: 'ok' })
  ];
  for (const reply of replies) {
    const adapter = imagesFixture(reply);
    await assert.rejects(adapter.run(prompt, { id }), isUncertain);
    // Exactly one POST and nothing else: no second request for a URL.
    assert.equal(adapter.calls.length, 1);
  }
});
function imageReplyBody(bytes) {
  return { b64_json: bytes.toString('base64') };
}

test('openai-images rejects malformed base64 and payloads whose magic is not PNG/JPEG/WebP', async () => {
  const good = pngBytes.toString('base64');
  const payloads = ['not base64!!', 'AAAAA', '', '====', 'QQ=', `${good}=`, `${good.slice(0, 4)}-${good.slice(4)}`,
    `${good.slice(0, 8)} ${good.slice(8)}`, good.replace(/=+$/, ''),
    Buffer.from('GIF89a-not-an-allowed-type').toString('base64'),
    Buffer.from('plain text body, definitely not an image').toString('base64'),
    Buffer.from([0xff, 0xd8]).toString('base64'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
    Buffer.from('RIFF....WAVEfmt ').toString('base64')];
  for (const payload of payloads) {
    const adapter = imagesFixture(() => Response.json({ data: [{ b64_json: payload }] }));
    await assert.rejects(adapter.run(prompt, { id }), isUncertain);
    assert.equal(adapter.calls.length, 1);
  }
});

test('openai-images bounds the inline payload by 8 MiB and by the reply body size', async () => {
  // 8 MiB + 1 byte stays inside the image envelope cap but decodes one byte past the allowance.
  const oversizedPayload = Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64');
  const oversized = imagesFixture(() => Response.json({ data: [{ b64_json: oversizedPayload }] }));
  await assert.rejects(oversized.run(prompt, { id }), isUncertain);
  assert.equal(oversized.calls.length, 1);

  // Undeclared length: still bounded while streaming.
  let cancelled = false;
  const undeclared = imagesFixture(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(11_300_000)); }, cancel() { cancelled = true; }
  }), { headers: { 'Content-Type': 'application/json' } }));
  await assert.rejects(undeclared.run(prompt, { id }), isUncertain);
  assert.equal(cancelled, true);

  // Declared oversize length is refused before reading the body.
  const declared = imagesFixture(() => new Response('{}', { headers: {
    'Content-Type': 'application/json', 'Content-Length': '11300000'
  } }));
  await assert.rejects(declared.run(prompt, { id }), isUncertain);

  // A rejection reply keeps the 64 KiB JSON limit even for openai-images.
  const oversizedRejection = imagesFixture(() => Response.json(
    { error: { message: `${secret}${'x'.repeat(70 * 1024)}` } }, { status: 400 }));
  await assert.rejects(oversizedRejection.run(prompt, { id }), isUncertain);
});

test('openai-images rejection is definitive only for a structured error body without data', async () => {
  const definitive = [
    [400, { error: { type: 'invalid_request_error', code: 'invalid_value', message: secret } }],
    [400, { error: { message: secret } }],
    [401, { error: { type: 'authentication_error', code: 'invalid_api_key' } }],
    [403, { error: { code: 'insufficient_permissions' } }],
    [422, { error: { type: 'invalid_request_error' } }],
    [429, { error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: secret } }]
  ];
  for (const [status, body] of definitive) {
    const adapter = imagesFixture(() => Response.json(body, { status }));
    await assert.rejects(adapter.run(prompt, { id }), isRejected);
    assert.equal(adapter.calls.length, 1);
  }
  const ambiguous = [
    [400, { error: { message: secret }, data: [] }],
    [401, { error: { message: secret }, data: [{ b64_json: pngBytes.toString('base64') }] }],
    [400, { error: secret }],
    [400, { error: [secret] }],
    [400, { error: null }],
    [400, { message: secret }],
    [400, {}],
    [400, []],
    [429, { detail: secret }],
    [500, { error: { type: 'server_error', message: secret } }],
    [503, { error: { message: secret } }]
  ];
  for (const [status, body] of ambiguous) {
    const adapter = imagesFixture(() => Response.json(body, { status }));
    await assert.rejects(adapter.run(prompt, { id }), isUncertain);
    assert.equal(adapter.calls.length, 1);
  }
});

test('openai-images responses with data but no usable payload, or a 2xx error body, stay ambiguous', async () => {
  const cases = [
    () => Response.json({ data: [{ b64_json: 42 }] }),
    () => Response.json({ data: [{ b64_json: null }] }),
    () => Response.json({ data: [null] }),
    () => Response.json({ data: 'b64' }),
    () => Response.json({ error: { message: secret } }),
    () => Response.json({ data: [{ b64_json: pngBytes.toString('base64') }], error: { message: secret } }),
    () => new Response('', { headers: { 'Content-Type': 'application/json' } })
  ];
  for (const reply of cases) {
    const adapter = imagesFixture(reply);
    await assert.rejects(adapter.run(prompt, { id }), isUncertain);
    assert.equal(adapter.calls.length, 1);
  }
});

// ---- openai-images-edit: reference-image rewriting --------------------------

const referenceFor = (bytes, mime_type = 'image/png') => ({ mime_type, data: bytes });
const editInput = (bytes, extra = {}) => ({ ...prompt, reference: referenceFor(bytes), ...extra });
const isInvalidInput = err => err.code === 'MODEL_INPUT_INVALID' && err.status === 400 && err.definitive === true &&
  !String(err.stack).includes(secret) && !('cause' in err);
const neverFetch = () => assert.fail('unexpected POST');

test('openai-images-edit posts multipart with the documented fields and the reference bytes', async () => {
  const cases = [[pngBytes, 'image/png', 'reference.png'], [jpegBytes, 'image/jpeg', 'reference.jpg'],
    [webpBytes, 'image/webp', 'reference.webp']];
  for (const [bytes, mime, filename] of cases) {
    const adapter = editFixture(() => imageReply(pngBytes));
    const result = await adapter.run({ ...prompt, reference: referenceFor(bytes, mime) }, { id });
    assert.equal(adapter.calls.length, 1);
    const [call] = adapter.calls;
    // MODEL_IMAGE_EDIT_URL is unset, so the generation URL is reused.
    assert.equal(call.url, 'https://model.example.invalid/image');
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.headers.Authorization, `Bearer ${secret}`);
    assert.equal(call.headers['X-Request-Id'], id);
    // fetch must own the multipart boundary: this module never sets Content-Type.
    assert.equal(Object.hasOwn(call.headers, 'Content-Type'), false);
    assert.equal(Object.hasOwn(call.headers, 'content-type'), false);
    const form = call.data;
    assert.ok(form instanceof FormData, 'the edit request body must be multipart FormData');
    assert.deepEqual([...form.keys()].sort(), ['image', 'model', 'n', 'prompt', 'response_format', 'size']);
    assert.equal(form.get('model'), 'test/image');
    assert.equal(form.get('prompt'), prompt.prompt);
    assert.equal(form.get('n'), '1');
    assert.equal(form.get('response_format'), 'b64_json');
    assert.equal(form.get('size'), '1024x1024');
    const image = form.get('image');
    assert.equal(image.name, filename);
    assert.equal(image.type, mime);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
    // Same reply contract as openai-images: opaque id, bytes off-enumerable only.
    assert.match(result.asset_id, uuidPattern);
    assert.deepEqual(Object.keys(result), ['asset_id', 'mime_type']);
  }
});

test('openai-images-edit maps aspect_ratio to size and prefers MODEL_IMAGE_EDIT_URL', async () => {
  const sizes = [[undefined, '1024x1024'], ['1:1', '1024x1024'], ['4:3', '1024x768'], ['3:4', '768x1024'],
    ['16:9', '1280x720'], ['9:16', '720x1280']];
  for (const [aspect, size] of sizes) {
    const adapter = editFixture(() => imageReply(pngBytes));
    await adapter.run(editInput(pngBytes, aspect === undefined ? {} : { aspect_ratio: aspect }), { id });
    assert.equal(adapter.calls.length, 1);
    assert.equal(adapter.calls[0].data.get('size'), size);
  }
  const editUrl = 'https://model.example.invalid/image/edit';
  const overridden = editFixture(() => imageReply(pngBytes), { MODEL_IMAGE_EDIT_URL: editUrl });
  await overridden.run(editInput(pngBytes), { id });
  assert.equal(overridden.calls[0].url, editUrl);
  // The generation protocol keeps using MODEL_IMAGE_URL; the override is image-edit only.
  const generation = imagesFixture(() => imageReply(pngBytes), { MODEL_IMAGE_EDIT_URL: editUrl });
  await generation.run(prompt, { id });
  assert.equal(generation.calls[0].url, 'https://model.example.invalid/image');
  // The override is validated by the same HTTPS rules as MODEL_IMAGE_URL.
  for (const value of ['http://model.example.invalid/edit', `https://${secret}@model.example.invalid/edit`,
    `https://model.example.invalid/edit?key=${secret}`, 'https://model.example.invalid/#', 'https://model.example.invalid\\edit',
    'https://model.example.invalid/edit\npath', '/relative/edit']) {
    assert.throws(() => loadModelProviders({ ...envFor('image'), ...editEnv, MODEL_IMAGE_EDIT_URL: value }, { fetchImpl: neverFetch }),
      err => err.message === 'Invalid model provider configuration: MODEL_IMAGE_EDIT_URL');
  }
});

test('openai-images-edit requires a reference: missing or malformed is a definitive 400 before any POST', async () => {
  const missing = editFixture(neverFetch);
  await assert.rejects(missing.run(prompt, { id }), isInvalidInput);
  await assert.rejects(missing.run({ ...prompt, aspect_ratio: '16:9' }, { id }), isInvalidInput);
  assert.equal(missing.calls.length, 0);
  const badReferences = [null, undefined, 'bytes', 42, [], {}, { mime_type: 'image/png' }, { data: pngBytes },
    { mime_type: 'image/gif', data: pngBytes }, { mime_type: 'image/svg+xml', data: pngBytes },
    { mime_type: 'image/png', data: pngBytes.toString('base64') }, { mime_type: 'image/png', data: pngBytes, url: 'https://example.invalid/x' },
    { mime_type: 'image/png', data: Buffer.alloc(0) }, { mime_type: 'image/png', data: Buffer.alloc(6 * 1024 * 1024 + 1) },
    { mime_type: 'image/png', data: new Uint16Array(8) }, { mime_type: 'image/png', data: { length: 2, 0: 1, 1: 300 } },
    { mime_type: 'image/png', data: { length: 2, 0: 1 } }, { mime_type: 'image/png', data: { length: 2, 0: 1, 1: 2, extra: 3 } },
    { mime_type: 'image/png', data: { 0: 1, 1: 2 } },
    { get mime_type() { return 'image/png'; }, data: pngBytes }, { mime_type: 'image/png', get data() { return pngBytes; } }];
  for (const reference of badReferences) {
    await assert.rejects(missing.run({ ...prompt, reference }, { id }), isInvalidInput);
    assert.equal(missing.calls.length, 0);
  }
  // Exactly 6 MiB is still inside the allowance.
  const boundary = editFixture(() => imageReply(pngBytes));
  const bytes = Buffer.alloc(6 * 1024 * 1024, 0x89);
  await boundary.run({ ...prompt, reference: referenceFor(bytes) }, { id });
  assert.equal(boundary.calls.length, 1);
  assert.equal(boundary.calls[0].data.get('image').size, 6 * 1024 * 1024);
});

test('a reference on openai-images or trusted-media-v1 is rejected instead of silently dropped', async () => {
  const generation = imagesFixture(neverFetch);
  await assert.rejects(generation.run(editInput(pngBytes), { id }), isInvalidInput);
  assert.equal(generation.calls.length, 0);
  const bridge = fixture('image', neverFetch);
  await assert.rejects(bridge.run(editInput(pngBytes), { id }), isInvalidInput);
  assert.equal(bridge.calls.length, 0);
  // The pure normalizer only checks shape — it cannot know the configured protocol.
  assert.deepEqual(Object.keys(normalizeModelInput('image', editInput(pngBytes))), ['prompt', 'reference']);
  // Chat never accepts a reference.
  assert.throws(() => normalizeModelInput('chat', { ...prompt, reference: referenceFor(pngBytes) }), { code: 'MODEL_INPUT_INVALID' });
  // Video does: an image-to-video first frame travels inside the envelope.
  assert.deepEqual(Object.keys(normalizeModelInput('video', { ...prompt, reference: referenceFor(pngBytes) })), ['prompt', 'reference']);
});

test('openai-images-edit detects PNG/JPEG/WebP, returns fresh opaque ids and non-enumerable bytes', async () => {
  const seen = new Set();
  for (const [bytes, mime] of [[pngBytes, 'image/png'], [jpegBytes, 'image/jpeg'], [webpBytes, 'image/webp']]) {
    const adapter = editFixture(() => imageReply(bytes, { revised_prompt: secret }));
    const result = await adapter.run(editInput(pngBytes), { id });
    assert.deepEqual(result, { asset_id: result.asset_id, mime_type: mime });
    assert.match(result.asset_id, uuidPattern);
    assert.equal(seen.has(result.asset_id), false);
    seen.add(result.asset_id);
    const descriptor = Object.getOwnPropertyDescriptor(result, 'data');
    assert.ok(descriptor, 'bytes must be exposed on the `data` field');
    assert.equal(descriptor.enumerable, false);
    assert(Buffer.isBuffer(descriptor.value));
    assert.deepEqual(descriptor.value, bytes);
    const serialized = JSON.stringify(result);
    assert.equal(serialized, JSON.stringify({ asset_id: result.asset_id, mime_type: mime }));
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(bytes.toString('base64')), false);
    assert.equal(adapter.calls.length, 1);
  }
});

test('openai-images-edit never dereferences a url reply and keeps the images reply rules', async () => {
  const ambiguousReplies = [
    () => Response.json({ data: [{ url: `https://blob.example.invalid/x?key=${secret}` }] }),
    () => Response.json({ data: [{ url: 'https://blob.example.invalid/x', b64_json: pngBytes.toString('base64') }] }),
    () => Response.json({ data: [] }),
    () => Response.json({ data: [imageReplyBody(pngBytes), imageReplyBody(pngBytes)] }),
    () => Response.json({ data: [{ b64_json: Buffer.from('GIF89a-not-an-allowed-type').toString('base64') }] }),
    () => Response.json({ error: { message: secret }, data: [{ b64_json: pngBytes.toString('base64') }] }),
    () => new Response('', { headers: { 'Content-Type': 'application/json' } })
  ];
  for (const reply of ambiguousReplies) {
    const adapter = editFixture(reply);
    await assert.rejects(adapter.run(editInput(pngBytes), { id }), isUncertain);
    assert.equal(adapter.calls.length, 1);
  }
  // Same narrow definitive rule as openai-images.
  for (const [status, body] of [[400, { error: { type: 'invalid_request_error', code: 'invalid_value', message: secret } }],
    [401, { error: { code: 'invalid_api_key' } }], [429, { error: { type: 'rate_limit_error' } }]]) {
    const adapter = editFixture(() => Response.json(body, { status }));
    await assert.rejects(adapter.run(editInput(pngBytes), { id }), isRejected);
    assert.equal(adapter.calls.length, 1);
  }
  for (const [status, body] of [[400, { error: { message: secret }, data: [] }], [400, { error: secret }],
    [400, { message: secret }], [422, { detail: secret }], [500, { error: { type: 'server_error' } }]]) {
    const adapter = editFixture(() => Response.json(body, { status }));
    await assert.rejects(adapter.run(editInput(pngBytes), { id }), isUncertain);
    assert.equal(adapter.calls.length, 1);
  }
});

test('normalizeModelInput copies the reference bytes and never mutates the caller buffer', () => {
  const bytes = Buffer.from(pngBytes);
  const snapshot = Buffer.from(bytes);
  const reference = { mime_type: 'image/png', data: bytes };
  const normalized = normalizeModelInput('image', { prompt: prompt.prompt, reference });
  // Normalizing alone leaves the caller's bytes untouched and returns a copy.
  assert.deepEqual(bytes, snapshot);
  assert.notStrictEqual(normalized.reference.data, bytes);
  assert.deepEqual(normalized.reference.data, snapshot);
  // A later caller-side mutation cannot rewrite what was normalized…
  bytes[1] = 0xff;
  assert.deepEqual(normalized.reference.data, snapshot);
  // …and mutating the normalized copy cannot rewrite the caller's buffer.
  normalized.reference.data[0] = 0x00;
  assert.deepEqual(bytes, Buffer.concat([snapshot.subarray(0, 1), Buffer.from([0xff]), snapshot.subarray(2)]));
  // A typed-array view keeps only its own window; array-likes are accepted too.
  const backing = Buffer.concat([Buffer.from([1, 2]), pngBytes, Buffer.from([3])]);
  const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, pngBytes.length);
  const fromView = normalizeModelInput('image', { prompt: prompt.prompt, reference: { mime_type: 'image/webp', data: view } });
  assert.deepEqual(fromView.reference.data, pngBytes);
  view[0] = 0x00;
  assert.deepEqual(fromView.reference.data, pngBytes);
  const arrayLike = { length: 3, 0: 0x89, 1: 0x50, 2: 0x4e };
  const fromArrayLike = normalizeModelInput('image', { prompt: prompt.prompt, reference: { mime_type: 'image/png', data: arrayLike } });
  assert.deepEqual(fromArrayLike.reference.data, Buffer.from([0x89, 0x50, 0x4e]));
  arrayLike[0] = 0x00;
  assert.deepEqual(fromArrayLike.reference.data, Buffer.from([0x89, 0x50, 0x4e]));
});


test('a video first frame is sent as base64 inside the trusted envelope', async () => {
  const adapter = fixture('video', () => trustedReply('video'));
  const result = await adapter.run({ prompt: '宝宝穿着睡衣在客厅转圈', duration_seconds: 10, aspect_ratio: '9:16', reference: referenceFor(pngBytes) }, { id });
  assert.equal(result.mime_type, 'video/mp4');
  const sent = adapter.calls[0].data;
  assert.equal(sent.kind, 'video');
  assert.equal(sent.input.duration_seconds, 10);
  assert.equal(sent.input.aspect_ratio, '9:16');
  assert.equal(sent.input.reference.mime_type, 'image/png');
  assert.equal(sent.input.reference.data_base64, pngBytes.toString('base64'));
  assert.equal(sent.input.reference.data, undefined, 'raw bytes must not be serialised');
  // Text-to-video callers keep the exact previous payload.
  const plainAdapter = fixture('video', () => trustedReply('video'));
  await plainAdapter.run({ prompt: '海边日落', duration_seconds: 5 }, { id });
  assert.deepEqual(Object.keys(plainAdapter.calls[0].data.input), ['prompt', 'duration_seconds']);
});


/* ---------------- openai-images-url：上游只回 URL 时由服务器取回 ---------------- */

const urlEnv = { MODEL_IMAGE_PROTOCOL: 'openai-images-url' };
const urlReply = (url) => Response.json({ created: 0, data: [{ url }] });

test('openai-images-url downloads the URL its upstream returned', async () => {
  const { run, calls } = fixture('image', (options) => (
    options.method === 'GET' ? new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
      : urlReply('https://cdn.example.invalid/a.png')), urlEnv);
  const result = await run(prompt, { id });
  assert.equal(result.mime_type, 'image/png');
  assert.match(result.asset_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(result.data, pngBytes);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].redirect, 'manual');
});

test('the URL reply is refused when it is not https, redirects, or is oversized', async () => {
  const plain = fixture('image', () => urlReply('http://cdn.example.invalid/a.png'), urlEnv);
  await assert.rejects(() => plain.run(prompt, { id }), isUncertain);

  const redirect = fixture('image', (options) => (
    options.method === 'GET' ? new Response(null, { status: 302, headers: { location: 'https://evil.invalid/' } })
      : urlReply('https://cdn.example.invalid/a.png')), urlEnv);
  await assert.rejects(() => redirect.run(prompt, { id }), isUncertain);

  const huge = fixture('image', (options) => (
    options.method === 'GET'
      ? new Response('x', { status: 200, headers: { 'content-length': String(64 * 1024 * 1024) } })
      : urlReply('https://cdn.example.invalid/a.png')), urlEnv);
  await assert.rejects(() => huge.run(prompt, { id }), isUncertain);

  const notImage = fixture('image', (options) => (
    options.method === 'GET' ? new Response('not an image', { status: 200 })
      : urlReply('https://cdn.example.invalid/a.png')), urlEnv);
  await assert.rejects(() => notImage.run(prompt, { id }), isUncertain);
});

test('a url alongside b64_json stays ambiguous, and openai-images still never fetches URLs', async () => {
  const mixed = fixture('image', () => Response.json({ data: [{ b64_json: pngBytes.toString('base64'), url: 'https://cdn.example.invalid/a.png' }] }), urlEnv);
  await assert.rejects(() => mixed.run(prompt, { id }), isUncertain);

  const strict = fixture('image', () => urlReply('https://cdn.example.invalid/a.png'));
  await assert.rejects(() => strict.run(prompt, { id }), isUncertain);
});

test('a loopback endpoint may use plain HTTP, anything else may not', () => {
  const ok = { MODEL_CHAT_PROTOCOL: 'openai-chat', MODEL_CHAT_URL: 'http://127.0.0.1:3001/v1/chat/completions',
    MODEL_CHAT_API_KEY: secret, MODEL_CHAT_MODEL: 'test/chat', MODEL_CHAT_POINTS: '1' };
  assert.ok(loadModelProviders(ok, { fetchImpl: async () => Response.json({}) }).chat);

  for (const url of ['http://gateway.example.invalid/v1', 'http://10.0.0.5/v1', 'http://192.168.1.9/v1']) {
    assert.throws(() => loadModelProviders({ ...ok, MODEL_CHAT_URL: url }, { fetchImpl: async () => Response.json({}) }),
      /MODEL_CHAT_URL/, url);
  }
});


/* ---- openai-images-url 的混合通道：带参考图走 images/edits ---- */

test('a reference photo is mirrored to the images/edits endpoint as multipart', async () => {
  const { run, calls } = fixture('image', (options) => (
    options.method === 'GET' ? new Response(pngBytes, { status: 200 })
      : urlReply('https://cdn.example.invalid/e.png')),
  { ...urlEnv, MODEL_IMAGE_EDIT_URL: 'https://gateway.example.invalid/v1/images/edits' });
  const result = await run({ prompt: '把马克杯放到纯白背景上', reference: { mime_type: 'image/png', data: pngBytes } }, { id });
  assert.equal(result.mime_type, 'image/png');
  assert.match(String(calls[0].url), /\/images\/edits$/);
  assert.ok(calls[0].body instanceof FormData);
  assert.equal(calls[1].method, 'GET');
});

test('without a reference the same protocol stays on the JSON generation path', async () => {
  const { run, calls } = fixture('image', (options) => (
    options.method === 'GET' ? new Response(pngBytes, { status: 200 }) : urlReply('https://cdn.example.invalid/g.png')),
  { ...urlEnv, MODEL_IMAGE_EDIT_URL: 'https://gateway.example.invalid/v1/images/edits' });
  await run(prompt, { id });
  assert.match(String(calls[0].url), /\/image$|\/images\/generations$/);
  assert.equal(typeof calls[0].body, 'string');
});

test('a reference photo is refused when no edit endpoint is configured', async () => {
  const { run } = fixture('image', () => urlReply('https://cdn.example.invalid/a.png'), urlEnv);
  await assert.rejects(() => run({ prompt: 'x', reference: { mime_type: 'image/png', data: pngBytes } }, { id }),
    error => error.code === 'MODEL_INPUT_INVALID' && error.definitive === true);
});
