'use strict';
// No third-party dependencies. stdout is reserved exclusively for MCP JSON-RPC.
const http = require('node:http');
const crypto = require('node:crypto');
const readline = require('node:readline');
const token = process.env.SOUTUI_MCP_TOKEN;
if (!token || token.length < 32) { console.error('SOUTUI_MCP_TOKEN must contain at least 32 characters'); process.exit(1); }
const HOST = '127.0.0.1', PORT = 18977, MAX_BODY = 16384, TIMEOUT = 50000, MAX_PENDING = 32;
const pending = new Map();
function safeStatus(value) {
  // Default-deny: never return arbitrary strings, URLs, cookies, tokens, IDs, or error messages.
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const out = {};
  for (const key of ['connected', 'ready', 'busy']) if (typeof src[key] === 'boolean') out[key] = src[key];
  for (const key of ['pendingCount', 'completedCount', 'failedCount']) if (Number.isSafeInteger(src[key]) && src[key] >= 0 && src[key] <= 1000000000) out[key] = src[key];
  if (['idle', 'working', 'error', 'unknown'].includes(src.state)) out.state = src.state;
  if (['page_not_open', 'unknown', 'multiple_tabs', 'running', 'paused', 'idle'].includes(src.status)) out.status = src.status;
  if (typeof src.running === 'boolean' || src.running === null) out.running = src.running;
  for (const key of ['paused', 'draining']) if (typeof src[key] === 'boolean') out[key] = src[key];
  if (src.stats && typeof src.stats === 'object' && !Array.isArray(src.stats)) {
    out.stats = {};
    for (const key of ['attempted', 'succeeded', 'failed', 'skipped', 'processed', 'success']) {
      const n = src.stats[key]; if (Number.isSafeInteger(n) && n >= 0 && n <= 1000000000) out.stats[key] = n;
    }
  }
  return out;
}
function sameToken(header) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7)), b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function reply(res, code, data, origin) {
  const payload = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(origin ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {}) });
  res.end(payload);
}
const server = http.createServer((req, res) => {
  const host = req.headers.host;
  const origin = req.headers.origin;
  // Browser extension IDs contain exactly 32 characters in a-p.
  const validOrigin = typeof origin === 'string' && /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
  if (host !== `${HOST}:${PORT}` || !validOrigin) return reply(res, 403, { error: 'forbidden' });
  if (req.method === 'OPTIONS' && ['/poll', '/result'].includes(req.url)) {
    res.writeHead(204, { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600' }); return res.end();
  }
  if (req.method !== 'POST' || !['/poll', '/result'].includes(req.url)) return reply(res, 404, { error: 'not found' }, origin);
  if (!sameToken(req.headers.authorization)) return reply(res, 401, { error: 'unauthorized' }, origin);
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return reply(res, 415, { error: 'JSON required' }, origin);
  if (Number(req.headers['content-length']) > MAX_BODY) { req.resume(); return reply(res, 413, { error: 'body too large' }, origin); }
  let body = '', size = 0, exceeded = false;
  req.on('data', chunk => { size += chunk.length; if (size > MAX_BODY) { exceeded = true; body = ''; } else if (!exceeded) body += chunk.toString('utf8'); });
  req.on('end', () => {
    if (exceeded) return reply(res, 413, { error: 'body too large' }, origin);
    let data; try { data = JSON.parse(body); } catch { return reply(res, 400, { error: 'invalid JSON' }, origin); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return reply(res, 400, { error: 'invalid object' }, origin);
    if (req.url === '/poll') {
      for (const [id, task] of pending) if (!task.delivered) { task.delivered = true; return reply(res, 200, { task: { id, method: 'status' } }, origin); }
      return reply(res, 200, { task: null }, origin);
    }
    const task = typeof data.id === 'string' && pending.get(data.id);
    if (!task || !task.delivered) return reply(res, 404, { error: 'unknown task' }, origin);
    if (!data.result || typeof data.result !== 'object' || Array.isArray(data.result)) return reply(res, 400, { error: 'invalid result' }, origin);
    pending.delete(data.id); clearTimeout(task.timer); task.resolve(safeStatus(data.result));
    return reply(res, 200, { ok: true }, origin);
  });
});
server.on('error', err => { console.error(`Bridge failed: ${err.message}`); process.exit(1); });
server.listen(PORT, HOST);
function status() {
  if (pending.size >= MAX_PENDING) return Promise.reject(new Error('status queue full'));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('plugin status timed out')); }, TIMEOUT);
    pending.set(id, { resolve, timer, delivered: false });
  });
}
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
function rpcError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
async function handle(msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id ?? null, -32600, 'Invalid Request');
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  if (!hasId) return;
  const id = msg.id;
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'soutui-status', version: '1.0.0' } } });
  if (msg.method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (msg.method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: [{ name: 'status', description: 'Query the browser extension status (read-only).', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] } });
  if (msg.method === 'tools/call') {
    if (msg.params?.name !== 'status') return rpcError(id, -32602, 'Only status is supported');
    const args = msg.params.arguments ?? {};
    if (typeof args !== 'object' || args === null || Array.isArray(args) || Object.keys(args).length) return rpcError(id, -32602, 'status takes no arguments');
    try { const result = await status(); send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } }); }
    catch (err) { send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: err.message }] } }); }
    return;
  }
  return rpcError(id, -32601, 'Method not found');
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => { try { const msg = JSON.parse(line); void handle(msg); } catch { rpcError(null, -32700, 'Parse error'); } });
rl.on('close', () => { server.close(); for (const task of pending.values()) clearTimeout(task.timer); process.exit(0); });
