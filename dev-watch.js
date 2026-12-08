'use strict';
// Zero-dependency, loopback-only, read-only extension source fingerprint server.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.join(__dirname, 'plugin-lite');
const port = 18978;
function fingerprint() {
  const hash = crypto.createHash('sha256');
  function walk(dir, prefix) {
    for (const ent of fs.readdirSync(dir, {withFileTypes:true}).sort((a,b) => a.name.localeCompare(b.name, 'en'))) {
      const rel = prefix ? prefix + '/' + ent.name : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue; // do not watch paths outside the extension tree
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) {
        const data = fs.readFileSync(full);
        hash.update(String(Buffer.byteLength(rel)) + ':' + rel + ':' + data.length + ':');
        hash.update(data);
      }
    }
  }
  walk(root, '');
  return hash.digest('hex');
}
const server = http.createServer((req, res) => {
  // No CORS or write API. Host filtering also rejects DNS-rebinding hosts.
  if (req.headers.host !== `127.0.0.1:${port}` || req.method !== 'GET' || req.url !== '/version') {
    res.writeHead(404, {'Cache-Control':'no-store'}); return res.end();
  }
  try {
    const revision = fingerprint();
    res.writeHead(200, {'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff'});
    res.end(JSON.stringify({protocol:'soutui-dev-notice-v1', revision}));
  } catch (err) {
    console.error('Fingerprint failed:', err.message);
    res.writeHead(503, {'Cache-Control':'no-store'}); res.end();
  }
});
server.on('error', err => { console.error('监听失败（端口可能已占用）:', err.message); process.exitCode = 1; });
server.listen(port, '127.0.0.1', () => console.log('开发监听已启动：http://127.0.0.1:' + port + '；关闭此窗口停止。'));
