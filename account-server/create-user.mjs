import { createInterface } from 'node:readline/promises';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from './store.mjs';

const args = process.argv.slice(2);
const admin = args.includes('--admin');
const login = args.find(x => x !== '--admin')?.trim().toLowerCase();
if (args.length !== (admin ? 2 : 1) || !/^[a-z0-9][a-z0-9_.-]{2,63}$/.test(login || '')) throw new Error('Usage: node create-user.mjs <账号> [--admin], password via stdin');
const rl = createInterface({input:process.stdin,terminal:false});
let password;
for await (const line of rl) { password = line; break; }
if (!password || password.length < 8 || Buffer.byteLength(password) > 256) throw new Error('密码至少 8 位，最多 256 字节');
const file = process.env.DB_PATH || fileURLToPath(new URL('./data/account.sqlite',import.meta.url));
mkdirSync(dirname(file),{recursive:true});
const store = openStore(file);
try {
  if (!await store.register(login,password)) throw new Error('账号已存在；未执行任何角色变更');
  if (admin) store.setAdmin(login);
  console.log(admin ? '管理员已创建：' + login : '用户已创建：' + login);
} finally { store.close(); }
