#!/usr/bin/env node
// CRX3 打包器（只用 Node 内置模块，不依赖 openssl / 第三方包）。
//
// 用途：把 account-server/web/download/plugin.zip 打成 Chrome 能识别的
// plugin.crx，并生成配套的 update.xml。有了这两样 + 一条注册表策略，
// Chrome 就会自己检查、下载、静默升级 —— 这是「加载已解压的扩展程序」永远
// 做不到的事。
//
// 用法：
//   node tools/crx_pack.mjs --init                    生成签名密钥（只做一次，务必备份）
//   node tools/crx_pack.mjs                           打 CRX + 生成 update.xml
//   node tools/crx_pack.mjs --base https://x.y       指定 codebase 用的公网源
//   node tools/crx_pack.mjs --verify                  重新解析并校验已有 CRX
//   node tools/crx_pack.mjs --write-key               把公钥写进 manifest 的 key（会改变扩展 ID！）
//   node tools/crx_pack.mjs --print-id                只打印扩展 ID
//
// CRX3 结构（Chromium components/crx_file/crx3.proto）：
//   "Cr24" + uint32le(3) + uint32le(headerLen) + header + zip
//   header = CrxFileHeader{ sha256_with_rsa=2 {public_key=1, signature=2}, signed_header_data=10000 }
//   signed_header_data = SignedData{ crx_id=1 }
//   签名原文 = "CRX3 SignedData\0" + uint32le(len(signed_header_data)) + signed_header_data + zip
//   扩展 ID = sha256(SPKI DER) 前 16 字节，每个半字节映射成 a~p

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'plugin-lite');
const OUT = path.join(ROOT, 'account-server', 'web', 'download');
const KEYS_DIR = path.join(ROOT, 'tools', 'keys');
const KEY_FILE = path.join(KEYS_DIR, 'plugin-key.pem');
const ZIP_FILE = path.join(OUT, 'plugin.zip');
const CRX_FILE = path.join(OUT, 'plugin.crx');
const XML_FILE = path.join(OUT, 'update.xml');
const VERSION_FILE = path.join(OUT, 'version.json');
const MANIFEST = path.join(SRC, 'manifest.json');
const DEFAULT_BASE = 'https://st.86969678.xyz';
const SIGNATURE_CONTEXT = Buffer.from('CRX3 SignedData\x00', 'latin1');

// ---------- protobuf / CRX3 编码 ----------

function varint(value) {
  const bytes = [];
  let n = value;
  while (n > 0x7f) { bytes.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  bytes.push(n);
  return Buffer.from(bytes);
}

function tag(field, wireType) { return varint(field * 8 + wireType); }

function bytesField(field, buf) {
  return Buffer.concat([tag(field, 2), varint(buf.length), buf]);
}

function le32(value) { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; }

function extensionIdFromPublicKey(publicKeyDer) {
  const hash = createHash('sha256').update(publicKeyDer).digest();
  const idBytes = hash.subarray(0, 16);
  let id = '';
  for (const byte of idBytes) {
    id += String.fromCharCode(97 + (byte >> 4));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return { id, idBytes };
}

function buildCrx(zipBuffer, publicKeyDer, privateKey) {
  const { idBytes } = extensionIdFromPublicKey(publicKeyDer);
  // SignedData { crx_id = 1 }
  const signedHeaderData = bytesField(1, idBytes);
  const signedPayload = Buffer.concat([
    SIGNATURE_CONTEXT,
    le32(signedHeaderData.length),
    signedHeaderData,
    zipBuffer
  ]);
  const signature = sign('sha256', signedPayload, privateKey);
  // AsymmetricKeyProof { public_key = 1; signature = 2 }
  const proof = Buffer.concat([bytesField(1, publicKeyDer), bytesField(2, signature)]);
  const header = Buffer.concat([
    bytesField(2, proof),          // sha256_with_rsa
    bytesField(10000, signedHeaderData)
  ]);
  const crx = Buffer.concat([Buffer.from('Cr24', 'latin1'), le32(3), le32(header.length), header, zipBuffer]);
  return { crx, signature, signedPayload, signedHeaderData };
}

// 把打出来的字节重新解析一遍，确认真能被 Chromium 的校验逻辑接受。
function verifyCrx(crxBuffer) {
  if (crxBuffer.subarray(0, 4).toString('latin1') !== 'Cr24') throw new Error('magic 不是 Cr24');
  const version = crxBuffer.readUInt32LE(4);
  if (version !== 3) throw new Error(`CRX 版本不是 3（实际 ${version}）`);
  const headerLen = crxBuffer.readUInt32LE(8);
  const header = crxBuffer.subarray(12, 12 + headerLen);
  const zip = crxBuffer.subarray(12 + headerLen);

  const fields = readFields(header);
  const proofs = fields.filter(f => f.field === 2);
  const signedHeaders = fields.filter(f => f.field === 10000);
  if (!proofs.length) throw new Error('header 里没有 sha256_with_rsa 证明');
  if (signedHeaders.length !== 1) throw new Error('header 里的 signed_header_data 数量不对');

  const proofFields = readFields(proofs[0].value);
  const publicKeyDer = proofFields.find(f => f.field === 1)?.value;
  const signature = proofFields.find(f => f.field === 2)?.value;
  if (!publicKeyDer || !signature) throw new Error('证明里缺 public_key 或 signature');

  const signedHeaderData = signedHeaders[0].value;
  const signedPayload = Buffer.concat([SIGNATURE_CONTEXT, le32(signedHeaderData.length), signedHeaderData, zip]);
  if (!verify('sha256', signedPayload, createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' }), signature)) {
    throw new Error('RSA 签名校验不通过');
  }

  const crxIdField = readFields(signedHeaderData).find(f => f.field === 1)?.value;
  const { id, idBytes } = extensionIdFromPublicKey(publicKeyDer);
  if (!crxIdField || !crxIdField.equals(idBytes)) throw new Error('signed_header_data 里的 crx_id 与公钥算出的 ID 不一致');

  return { id, zipSize: zip.length };
}

function readFields(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const t = readVarint(buf, i); i = t.next;
    const field = Math.floor(t.value / 8);
    const wire = t.value % 8;
    if (wire === 2) {
      const len = readVarint(buf, i); i = len.next;
      out.push({ field, value: buf.subarray(i, i + len.value) });
      i += len.value;
    } else if (wire === 0) {
      const v = readVarint(buf, i); i = v.next;
      out.push({ field, value: v.value });
    } else {
      throw new Error(`不支持的 protobuf wire type ${wire}`);
    }
  }
  return out;
}

function readVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  let i = offset;
  for (;;) {
    if (i >= buf.length) throw new Error('varint 越界');
    const byte = buf[i];
    i += 1;
    value += (byte & 0x7f) * (2 ** shift);
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (shift > 49) throw new Error('varint 过长');
  }
  return { value, next: i };
}

// ---------- 命令 ----------

function loadKey() {
  if (!existsSync(KEY_FILE)) {
    throw new Error(`密钥不存在：${KEY_FILE}\n先跑：node tools/crx_pack.mjs --init`);
  }
  const pem = readFileSync(KEY_FILE, 'utf8');
  const privateKey = createPrivateKey(pem);
  const publicKeyDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  return { privateKey, publicKeyDer, ...extensionIdFromPublicKey(publicKeyDer) };
}

function cmdInit() {
  if (existsSync(KEY_FILE)) {
    const { id } = loadKey();
    console.log(`密钥已存在，直接复用：${KEY_FILE}`);
    console.log(`扩展 ID：${id}`);
    return 0;
  }
  mkdirSync(KEYS_DIR, { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  writeFileSync(KEY_FILE, privateKey, { mode: 0o600 });
  const { id } = extensionIdFromPublicKey(publicKey);
  console.log(`已生成签名密钥：${KEY_FILE}`);
  console.log(`扩展 ID：${id}`);
  console.log('');
  console.log('⚠ 这把 key 是扩展身份的根：丢了就再也不能给已装机的用户推更新了（只能让他们重装）。');
  console.log('⚠ 不要提交到 git，不要打进 Docker 镜像（web/download 会被打进镜像，所以 key 放在 tools/keys）。');
  console.log('   备份建议：复制一份到密码管理器或离线仓库。');
  return 0;
}

function cmdBuild(baseArg) {
  const base = (baseArg || DEFAULT_BASE).replace(/\/+$/, '');
  const { privateKey, publicKeyDer, id } = loadKey();
  if (!existsSync(ZIP_FILE)) throw new Error(`插件包不存在：${ZIP_FILE}\n先跑：python tools/pack-plugin.py --notes "..."`);
  const meta = existsSync(VERSION_FILE) ? JSON.parse(readFileSync(VERSION_FILE, 'utf8')) : {};
  const version = String(meta.version || JSON.parse(readFileSync(MANIFEST, 'utf8')).version || '');
  if (!/^\d+(\.\d+){0,3}$/.test(version)) throw new Error(`版本号不合法：${version}`);

  const zip = readFileSync(ZIP_FILE);
  const { crx } = buildCrx(zip, publicKeyDer, privateKey);
  writeFileSync(CRX_FILE, crx);

  // Chrome 拿 update.xml 决定「有没有新版」：version 必须严格大于已装版本才会更新。
  const xml = [
    "<?xml version='1.0' encoding='UTF-8'?>",
    "<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>",
    `  <app appid='${id}'>`,
    `    <updatecheck codebase='${base}/download/plugin.crx' version='${version}'/>`,
    '  </app>',
    '</gupdate>',
    ''
  ].join('\n');
  writeFileSync(XML_FILE, xml, 'utf8');

  const checked = verifyCrx(readFileSync(CRX_FILE));
  console.log(`插件包     : ${path.relative(ROOT, ZIP_FILE)} (${zip.length} B)`);
  console.log(`CRX        : ${path.relative(ROOT, CRX_FILE)} (${crx.length} B)`);
  console.log(`update.xml : ${path.relative(ROOT, XML_FILE)}`);
  console.log(`扩展 ID    : ${id}`);
  console.log(`版本       : ${version}`);
  console.log(`codebase   : ${base}/download/plugin.crx`);
  console.log(`自校验     : 通过（签名有效，crx_id 与公钥一致，zip ${checked.zipSize} B）`);
  console.log('');
  console.log('下一步：部署这两个文件，然后给客户端写策略 ——');
  console.log(`  ${id};${base}/update.xml`);
  return 0;
}

function cmdVerify() {
  if (!existsSync(CRX_FILE)) throw new Error(`CRX 不存在：${CRX_FILE}`);
  const { id, zipSize } = verifyCrx(readFileSync(CRX_FILE));
  const key = loadKey();
  if (key.id !== id) throw new Error(`CRX 的 ID(${id}) 与当前密钥的 ID(${key.id}) 不一致 —— 打出来的包不是这把 key 签的`);
  console.log(`校验通过：ID=${id}，zip ${zipSize} B，签名与密钥一致`);
  if (existsSync(XML_FILE)) {
    const xml = readFileSync(XML_FILE, 'utf8');
    if (!xml.includes(`appid='${id}'`)) console.log('⚠ update.xml 里的 appid 与 CRX 的 ID 不一致，需要重跑打包');
    else console.log('update.xml 的 appid 与 CRX 一致');
  }
  return 0;
}

function cmdWriteKey() {
  const { publicKeyDer, id } = loadKey();
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  const b64 = publicKeyDer.toString('base64');
  if (manifest.key === b64) { console.log('manifest 里已有同一个 key，无需改动'); return 0; }
  const before = manifest.version;
  manifest.key = b64;
  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`已把公钥写入 ${path.relative(ROOT, MANIFEST)}（version ${before}）`);
  console.log(`⚠ 这会把扩展 ID 固定成 ${id}。`);
  console.log('⚠ 已装机的解压版会因此变成另一个扩展（chrome.storage 是按 ID 存的）：');
  console.log('   先在设置里导出配置备份，切到新 ID 后再导入，否则店铺/令牌/参数全丢。');
  return 0;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--init')) return cmdInit();
  if (args.includes('--verify')) return cmdVerify();
  if (args.includes('--write-key')) return cmdWriteKey();
  if (args.includes('--print-id')) { console.log(loadKey().id); return 0; }
  const baseIndex = args.indexOf('--base');
  return cmdBuild(baseIndex >= 0 ? args[baseIndex + 1] : undefined);
}

try {
  process.exitCode = main();
} catch (error) {
  console.error('✗ ' + (error && error.message ? error.message : error));
  process.exitCode = 1;
}
