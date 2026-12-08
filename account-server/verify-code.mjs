import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';

// Six-digit e-mail codes with a hard cap on guesses. The code itself is never
// stored: only an HMAC under a key that lives beside the database, so a copy of
// the database file alone cannot reveal a pending code.
const TTL = 600;
const COOLDOWN = 60;
const DAILY_CAP = 10;
const MAX_ATTEMPTS = 5;

function loadKey(file) {
  const existing = readFileSync(file);
  if (existing.length >= 32) return existing;
  throw new Error('验证码密钥文件无效');
}

function openKey(file) {
  try {
    const key = randomBytes(32);
    const fd = openSync(file, 'wx', 0o600);
    try { writeSync(fd, key); } finally { closeSync(fd); }
    return key;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    return loadKey(file);
  }
}

const day = seconds => new Date(seconds * 1000).toISOString().slice(0, 10);

export function openVerifyCodes({ db, keyFile }) {
  const key = openKey(keyFile);
  db.exec(`CREATE TABLE IF NOT EXISTS email_codes(
    email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL,
    day TEXT NOT NULL, day_count INTEGER NOT NULL DEFAULT 0);`);
  const get = db.prepare('SELECT * FROM email_codes WHERE email=?');
  const remove = db.prepare('DELETE FROM email_codes WHERE email=?');
  const put = db.prepare(`INSERT INTO email_codes(email,code_hash,expires,attempts,sent_at,day,day_count)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, expires=excluded.expires,
      attempts=0, sent_at=excluded.sent_at, day=excluded.day, day_count=excluded.day_count`);
  const bump = db.prepare('UPDATE email_codes SET attempts=attempts+1 WHERE email=?');
  const digest = (email, code) => createHmac('sha256', key).update(`${email}:${code}`).digest();

  return {
    // Throws an error carrying `.status` so the route can answer 429 directly.
    issue(email, now = Math.floor(Date.now() / 1000)) {
      const row = get.get(email);
      if (row && now - row.sent_at < COOLDOWN) {
        throw Object.assign(new Error(`请 ${COOLDOWN - (now - row.sent_at)} 秒后再获取验证码`), { status: 429 });
      }
      const today = day(now);
      const count = row && row.day === today ? row.day_count : 0;
      if (count >= DAILY_CAP) throw Object.assign(new Error('该邮箱今日获取验证码次数过多'), { status: 429 });
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      put.run(email, digest(email, code).toString('hex'), now + TTL, 0, now, today, count + 1);
      return { code, expires_in: TTL };
    },
    // Returns true only for the live code; every failure mode reads the same to
    // the caller so a wrong code cannot be told apart from an expired one.
    check(email, code, now = Math.floor(Date.now() / 1000)) {
      const row = get.get(email);
      const invalid = () => Object.assign(new Error('验证码不正确或已过期'), { status: 400 });
      if (!row || row.expires <= now) { if (row) remove.run(email); throw invalid(); }
      if (row.attempts >= MAX_ATTEMPTS) { remove.run(email); throw invalid(); }
      const candidate = digest(email, String(code));
      const stored = Buffer.from(row.code_hash, 'hex');
      const ok = stored.length === candidate.length && timingSafeEqual(stored, candidate);
      if (!ok) { bump.run(email); throw invalid(); }
      remove.run(email);
      return true;
    },
    drop(email) { remove.run(email); },
  };
}
