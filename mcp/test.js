'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const readline = require('node:readline');
const path = require('node:path');
const token = 'test-only-token-0123456789-abcdefgh';
const origin = 'chrome-extension://' + 'a'.repeat(32);
const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...process.env, SOUTUI_MCP_TOKEN: token }, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = ''; child.stderr.on('data', b => stderr += b);
let responses = new Map();
readline.createInterface({ input: child.stdout }).on('line', line => { const msg = JSON.parse(line); const resolve = responses.get(msg.id); if (resolve) { responses.delete(msg.id); resolve(msg); } });
let next = 1;
function rpc(method, params) { const id = next++; return new Promise(resolve => { responses.set(id, resolve); child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n'); }); }
function request(route, data, overrides = {}) { return new Promise((resolve, reject) => { const body = typeof data === 'string' ? data : JSON.stringify(data); const req = http.request({ host:'127.0.0.1', port:18977, path:route, method:'POST', headers: {host:'127.0.0.1:18977',origin,authorization:'Bearer '+token,'content-type':'application/json',...overrides} }, res => { let s=''; res.on('data', b => s += b); res.on('end', () => resolve({ status:res.statusCode, body: JSON.parse(s) })); }); req.on('error',reject); req.end(body); }); }
async function main() {
  // MCP server starts listening before it can process an initialize request.
  assert.equal((await rpc('initialize', {protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'test',version:'1'}})).result.serverInfo.name, 'soutui-status');
  const list = await rpc('tools/list', {}); assert.deepEqual(list.result.tools.map(x=>x.name), ['status']);
  assert.equal((await rpc('tools/call',{name:'publish',arguments:{}})).error.code,-32602);
  assert.equal((await rpc('tools/call',{name:'status',arguments:{method:'publish'}})).error.code,-32602);
  assert.equal((await request('/poll', {}, {authorization:'Bearer bad'})).status,401);
  assert.equal((await request('/poll', {}, {origin:'https://evil.example'})).status,403);
  assert.equal((await request('/poll', {}, {host:'localhost:18977'})).status,403);
  assert.equal((await request('/poll','x'.repeat(16385))).status,413);
  assert.equal((await request('/publish',{})).status,404);
  assert.deepEqual((await request('/poll',{})).body,{task:null});
  const result = rpc('tools/call',{name:'status',arguments:{}});
  // Process incoming RPC before polling by sending a ping after it.
  await rpc('ping', {});
  const poll = await request('/poll',{}); assert.equal(poll.body.task.method,'status');
  assert.deepEqual((await request('/poll',{})).body,{task:null});
  assert.equal((await request('/result',{id:'wrong',result:{}})).status,404);
  assert.equal((await request('/result',{id:poll.body.task.id,result:{connected:true,ready:false,busy:true,state:'working',pendingCount:3,token:'secret',url:'https://secret',message:'secret'}})).status,200);
  assert.deepEqual(JSON.parse((await result).result.content[0].text),{connected:true,ready:false,busy:true,pendingCount:3,state:'working'});
  assert.equal((await request('/result',{id:poll.body.task.id,result:{}})).status,404);
  console.log('All MCP and bridge tests passed');
}
main().catch(err => { console.error(err, stderr); process.exitCode=1; }).finally(() => { child.stdin.end(); });
