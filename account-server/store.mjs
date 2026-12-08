import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { openOperations } from './operations.mjs';
import { openModelBilling, modelAvailableBalanceSql } from './model-billing.mjs';

const derive = promisify(scrypt);
const hashToken = token => createHash('sha256').update(token).digest('hex');
export const sessionSeconds = 7 * 86400;
// 1 点 = 1 分, so a pack is simply its face value in points (see pricing.mjs).
export const packs = Object.freeze([
  Object.freeze({ id: 'starter', name: '小额包', points: 500, amount_fen: 500 }),
  Object.freeze({ id: 'standard', name: '常用包', points: 1000, amount_fen: 1000 }),
  Object.freeze({ id: 'pro', name: '批量包', points: 3000, amount_fen: 3000 }),
]);

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, account TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
    CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), request_id TEXT NOT NULL,
      pack TEXT NOT NULL, amount_fen INTEGER NOT NULL CHECK(amount_fen > 0), points INTEGER NOT NULL CHECK(points > 0),
      status TEXT NOT NULL CHECK(status IN ('pending','credited')), created INTEGER NOT NULL, credited INTEGER,
      UNIQUE(user_id, request_id));
    CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, created DESC);
    CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id), delta INTEGER NOT NULL CHECK(delta > 0), created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id, id DESC);`);
  // `account` is the login identifier. New accounts are e-mail addresses, but
  // the column keeps its name so an older deployment (and the non-e-mail
  // 管理员账号 created before the switch) needs no migration. The public shape
  // exposes it as `email`.
  const columns = db.prepare('PRAGMA table_info(users)').all().map(column => column.name);
  if (columns.includes('email') && !columns.includes('account')) db.exec('ALTER TABLE users RENAME COLUMN email TO account');
  // The extension reports the shop it is currently driving. It is advisory data
  // for the operator ("谁在跑哪个店"), never an authorization input.
  const userColumns = db.prepare('PRAGMA table_info(users)').all().map(column => column.name);
  for (const [name, type] of [['shop_id', 'TEXT'], ['shop_nick', 'TEXT'], ['shop_bound_at', 'INTEGER']]) {
    if (!userColumns.includes(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${type}`);
  }
  const getOrder = db.prepare('SELECT id,pack,amount_fen,points,status,created,credited FROM orders WHERE user_id=? AND id=?');
  // Payment columns arrived after the table shipped; add them in place.
  const orderColumns = db.prepare('PRAGMA table_info(orders)').all().map(column => column.name);
  for (const [name, type] of [['trade_no','TEXT'],['pay_type','TEXT'],['pay_url','TEXT']]) {
    if (!orderColumns.includes(name)) db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${type}`);
  }
  // Billing owns model_jobs, which the shared available-balance expression reads.
  // It must be created before openOperations prepares any statement using it.
  const billing = openModelBilling(db);
  const operations = openOperations(db);
  const account = db.prepare(`SELECT id,account AS email,account AS display_name,
    ${modelAvailableBalanceSql} AS balance_points FROM users WHERE id=?`);
  return {
    operations,
    billing,
    // Internal wiring only (model configuration lives in the same file). Never
    // exposed over HTTP.
    database: () => db,
    // Called by the plugin after it reads the current 千牛 shop. Returns false
    // for anything that is not a plausible shop id so bad input never lands.
    bindShop(userId, shopId, shopNick) {
      const id = String(shopId ?? '').trim();
      if (!/^\d{5,20}$/.test(id)) return false;
      const nick = String(shopNick ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      db.prepare('UPDATE users SET shop_id=?, shop_nick=?, shop_bound_at=? WHERE id=?')
        .run(id, nick || null, Date.now(), userId);
      return true;
    },
    setAdmin(login) {
      const user = db.prepare('SELECT id FROM users WHERE account=?').get(login);
      if (!user) throw new Error('用户不存在');
      db.prepare('INSERT OR IGNORE INTO admins(user_id) VALUES(?)').run(user.id);
    },
    close: () => db.close(),
    async register(login, password) {
      const salt = randomBytes(16).toString('hex');
      const hash = await derive(password, salt, 64);
      const id = randomUUID();
      const created = db.prepare('INSERT INTO users(id,account,salt,password_hash) VALUES(?,?,?,?) ON CONFLICT(account) DO NOTHING').run(id, login, salt, hash).changes === 1;
      return created ? id : null;
    },
    find(login) { return db.prepare('SELECT id FROM users WHERE account=?').get(login)?.id ?? null; },
    // 注册赠礼：一次性折成点数，记成一笔「活动赠送」调账。走同一张调账表，
    // 余额、用户点数明细、后台列表都不用另开口径；(actor, request_id) 有唯一约束，
    // 同一账号重复调用不会重复发。actor 就是用户自己 —— 系统发放，没有管理员经手。
    grantSignupBonus(userId, points) {
      if (!Number.isSafeInteger(points) || points <= 0) return false;
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = db.prepare(`SELECT ${modelAvailableBalanceSql} AS available FROM users WHERE id=?`).get(userId);
        if (!current) { db.exec('COMMIT'); return false; }
        const result = db.prepare(`INSERT INTO admin_point_adjustments(user_id,actor_user_id,request_id,delta,reason,created,balance_points)
          VALUES(?,?,?,?,'promotion',?,?) ON CONFLICT(actor_user_id,request_id) DO NOTHING`)
          .run(userId, userId, `signup-bonus:${userId}`, points, Date.now(), Number(current.available) + points);
        db.exec('COMMIT');
        return result.changes === 1;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    async authenticate(login, password) {
      const user = db.prepare('SELECT * FROM users WHERE account=?').get(login);
      const candidate = await derive(password, user?.salt || 'dummy-account-no-session', 64);
      const { timingSafeEqual } = await import('node:crypto');
      return timingSafeEqual(candidate, user?.password_hash || Buffer.alloc(64)) && user ? user.id : null;
    },
    session(id) {
      const token = randomBytes(32).toString('base64url');
      const now = Math.floor(Date.now()/1000);
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(now);
      db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(hashToken(token), id, now + sessionSeconds);
      return token;
    },
    user(token) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(token || '')) return null;
      return db.prepare('SELECT user_id FROM sessions WHERE digest=? AND expires>?').get(hashToken(token), Math.floor(Date.now()/1000))?.user_id;
    },
    logout(token) { if (token) db.prepare('DELETE FROM sessions WHERE digest=?').run(hashToken(token)); },
    account: id => account.get(id),
    orders: id => db.prepare(`SELECT id,request_id,pack,amount_fen,points,status,created,credited,pay_type,trade_no
      FROM orders WHERE user_id=? ORDER BY created DESC,rowid DESC LIMIT 50`).all(id),
    order: (id, orderId) => db.prepare(`SELECT id,request_id,pack,amount_fen,points,status,created,credited,pay_type,trade_no
      FROM orders WHERE user_id=? AND id=?`).get(id, orderId),
    attachGateway(orderId, { trade_no, pay_type, pay_url }) {
      db.prepare('UPDATE orders SET trade_no=?, pay_type=?, pay_url=? WHERE id=?').run(trade_no, pay_type, pay_url, orderId);
    },
    byTradeNo(outTradeNo) { return db.prepare('SELECT * FROM orders WHERE request_id=?').get(outTradeNo) ?? null; },
    // Crediting twice is a no-op, so a replayed gateway notice cannot mint points.
    settleOrder(orderId, { trade_no = null, pay_type = null } = {}) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const order = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
        if (!order || order.status === 'credited') { db.exec('COMMIT'); return false; }
        const now = Date.now();
        db.prepare('INSERT INTO ledger(user_id,order_id,delta,created) VALUES(?,?,?,?)').run(order.user_id, orderId, order.points, now);
        db.prepare(`UPDATE orders SET status='credited', credited=?,
          trade_no=COALESCE(?,trade_no), pay_type=COALESCE(?,pay_type) WHERE id=?`).run(now, trade_no, pay_type, orderId);
        db.exec('COMMIT');
        return true;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    ledger: id => db.prepare(`SELECT source, order_id, delta, reason, created FROM (
      SELECT 'order' AS source, order_id, delta, NULL AS reason, created, id FROM ledger WHERE user_id=?
      UNION ALL
      SELECT 'adjustment', NULL, delta, reason, created, id FROM admin_point_adjustments WHERE user_id=?
    ) ORDER BY created DESC, source, id DESC LIMIT 50`).all(id,id),
    jobs: id => db.prepare(`SELECT id,kind,points,state,created,updated FROM model_jobs
      WHERE user_id=? ORDER BY created DESC LIMIT 50`).all(id),
    createOrder(id, pack, requestId) {
      db.prepare(`INSERT INTO orders(id,user_id,request_id,pack,amount_fen,points,status,created)
        VALUES(?,?,?,?,?,?,'pending',?) ON CONFLICT(user_id,request_id) DO NOTHING`)
        .run(randomUUID(), id, requestId, pack.id, pack.amount_fen, pack.points, Date.now());
      return db.prepare('SELECT id,pack,amount_fen,points,status,created,credited FROM orders WHERE user_id=? AND request_id=?').get(id, requestId);
    },
    // Local testing only. A real adapter must verify the provider and match amount/currency/merchant before settling.
    creditDemoOrder(id, orderId) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const order = getOrder.get(id, orderId);
        if (order?.status === 'pending') {
          const now = Date.now();
          db.prepare('INSERT INTO ledger(user_id,order_id,delta,created) VALUES(?,?,?,?)').run(id, orderId, order.points, now);
          db.prepare("UPDATE orders SET status='credited', credited=? WHERE id=?").run(now, orderId);
        }
        db.exec('COMMIT');
        return getOrder.get(id, orderId);
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    },
  };
}
