'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, 'local_ai_patch.js'), 'utf8');
function setup(settings) {
  const calls = [];
  const sandbox = {
    PlatformClient: {}, URL, AbortController, setTimeout, clearTimeout,
    console: { log(){}, warn(){} },
    chrome: { storage: { local: { get(keys, cb) { if (cb) { cb({}); return; } return Promise.resolve(settings); } }, onChanged: { addListener(){} } }, runtime: { sendMessage() {}, lastError: null } },
    fetch: async (url, opts) => {
      if (String(url).startsWith('data:')) return { blob: async () => ({ size: 1 }) };
      calls.push({ url: String(url), opts });
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ scenes: ['自然窗边', '柔和背景'], style: '清新' }) } }] }) };
    }
  };
  vm.runInNewContext(source, sandbox);
  return { pc: sandbox.PlatformClient, calls };
}
test('enabled OpenAI chat uses configured base, model and bearer key', async () => {
  const { pc, calls } = setup({ openaiChatEnabled: true, openaiChatBaseUrl: 'https://example.com/v1/', openaiChatApiKey: 'test-secret', openaiChatModel: 'test-model' });
  const result = await pc.splitScenes('阳光下拍摄');
  assert.equal(result.source, 'ai');
  assert.equal(calls[0].url, 'https://example.com/v1/chat/completions');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer test-secret');
  assert.equal(JSON.parse(calls[0].opts.body).model, 'test-model');
});
test('disabled setting keeps existing default model path', async () => {
  const { pc, calls } = setup({ openaiChatEnabled: false });
  assert.equal((await pc.splitScenes('阳光下拍摄')).source, 'ai');
  assert.equal(JSON.parse(calls[0].opts.body).model, 'gemini-3.8-flash');
});
test('incomplete enabled configuration fails before making a network request', async () => {
  const { pc, calls } = setup({ openaiChatEnabled: true, openaiChatBaseUrl: 'https://example.com', openaiChatModel: 'test-model' });
  await assert.rejects(pc.splitScenes('阳光下拍摄'), /API Key/);
  assert.equal(calls.length, 0);
});
