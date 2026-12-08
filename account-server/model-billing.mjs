import { randomUUID } from 'node:crypto';

// Shared by billing, the legacy account view, and the admin debit guard.
// Expects the outer query to read FROM users. Successful jobs are permanent
// charges; running and review jobs are holds against the same available funds.
export const modelAvailableBalanceSql = `COALESCE((SELECT SUM(delta) FROM ledger WHERE user_id=users.id),0)
  + COALESCE((SELECT SUM(delta) FROM admin_point_adjustments WHERE user_id=users.id),0)
  - COALESCE((SELECT SUM(points) FROM model_jobs WHERE user_id=users.id AND state IN ('running','review','succeeded')),0)`;

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const validText = (value, max) => typeof value === 'string' && value.length <= max
  && value.trim().length > 0 && value.isWellFormed() && !/[\u0000-\u001f\u007f]/u.test(value);
const validObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function encode(value) {
  if (value === undefined) return null;
  let text;
  try { text = JSON.stringify(value); } catch { fail(400, '任务结算数据必须是 JSON'); }
  if (text === undefined) fail(400, '任务结算数据必须是 JSON');
  return text;
}

function toJob(row) {
  if (!row) return undefined;
  const { fingerprint, result_json, error_json, ...job } = row;
  return { ...job, result: result_json === null ? null : JSON.parse(result_json),
    error: error_json === null ? null : JSON.parse(error_json) };
}

// The caller supplies a DatabaseSync configured with a busy timeout and foreign
// keys (as in the account store). Initialize before preparing other balance reads.
export function openModelBilling(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_jobs (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      request_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      points INTEGER NOT NULL CHECK(points BETWEEN 0 AND 9007199254740991),
      fingerprint TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('running','review','succeeded','failed')),
      result_json TEXT,
      error_json TEXT,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      UNIQUE(user_id, request_id)
    ) STRICT;
  `);
  // 免费能力（比如对话记 0 点）要求 points 允许 0。老库的 CHECK 是「必须 ≥1」，
  // SQLite 改不了 CHECK，只能重建表；dispatch/assets 都不带外键，重建是安全的。
  const jobSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='model_jobs'").get()?.sql ?? '';
  if (jobSchema !== '' && !jobSchema.includes('points BETWEEN 0')) {
    db.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE model_jobs RENAME TO model_jobs_free_upgrade;
      CREATE TABLE model_jobs (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id),
        request_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        points INTEGER NOT NULL CHECK(points BETWEEN 0 AND 9007199254740991),
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('running','review','succeeded','failed')),
        result_json TEXT,
        error_json TEXT,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        UNIQUE(user_id, request_id)
      ) STRICT;
      INSERT INTO model_jobs(id,user_id,request_id,kind,points,fingerprint,state,result_json,error_json,created,updated)
        SELECT id,user_id,request_id,kind,points,fingerprint,state,result_json,error_json,created,updated
        FROM model_jobs_free_upgrade;
      DROP TABLE model_jobs_free_upgrade;
      COMMIT;
    `);
  }
  db.exec('CREATE INDEX IF NOT EXISTS model_jobs_balance ON model_jobs(user_id,state,points);');
  const byOwner = db.prepare('SELECT * FROM model_jobs WHERE user_id=? AND id=?');
  const byRequest = db.prepare('SELECT * FROM model_jobs WHERE user_id=? AND request_id=?');
  const byId = db.prepare('SELECT * FROM model_jobs WHERE id=?');
  const insert = db.prepare(`INSERT INTO model_jobs(id,user_id,request_id,kind,points,fingerprint,state,created,updated)
    VALUES(?,?,?,?,?,?,'running',?,?) RETURNING *`);
  const update = db.prepare(`UPDATE model_jobs SET state=?,result_json=?,error_json=?,updated=MAX(updated,?)
    WHERE id=? RETURNING *`);
  let balance;

  function transaction(run) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    get(user, id) {
      if (!validText(user, 128) || !validText(id, 128)) return undefined;
      return toJob(byOwner.get(user, id));
    },
    // Operator-only lookup that is not scoped to an owner. Never expose this to
    // a user-facing route: it would cross account boundaries.
    getById(id) {
      if (!validText(id, 128)) return undefined;
      return toJob(byId.get(id));
    },
    reserve(user, input) {
      if (!validObject(input) || !validText(user, 128)) fail(400, '任务请求参数无效');
      const { request_id, kind, points, fingerprint } = input;
      if (!validText(request_id, 128) || !validText(kind, 64) || !validText(fingerprint, 256)
          || !Number.isSafeInteger(points) || points < 0) fail(400, '任务请求参数无效');
      return transaction(() => {
        const prior = byRequest.get(user, request_id);
        if (prior) {
          if (prior.kind !== kind || prior.points !== points || prior.fingerprint !== fingerprint) {
            fail(409, '请求编号已用于其他模型任务');
          }
          return { job: toJob(prior), created: false };
        }
        // Resolve lazily because openOperations installs admin_point_adjustments.
        if (!balance) {
          balance = db.prepare(`SELECT ${modelAvailableBalanceSql} AS available FROM users WHERE id=?`);
          balance.setReadBigInts(true);
        }
        const account = balance.get(user);
        if (!account) fail(404, '用户不存在');
        // 0 点的任务（免费的对话）不占额度，余额为 0 也照跑。
        if (points > 0 && account.available < BigInt(points)) fail(402, '可用积分不足');
        const now = Date.now();
        const job = toJob(insert.get(randomUUID(), user, request_id, kind, points, fingerprint, now, now));
        // Only the creator may dispatch, after this transaction commits. Neither
        // a replay nor a restart reclaims a job whose dispatch outcome is unknown.
        return { job, created: true };
      });
    },
    // For trusted workers/reconciliation only; never expose settlement by ID as
    // a user operation. The first terminal outcome wins and cannot be reversed.
    settle(id, outcome) {
      if (!validText(id, 128) || !validObject(outcome)) fail(400, '任务结算参数无效');
      const { state, result, error } = outcome;
      if (!['succeeded', 'failed', 'review'].includes(state)) fail(400, '任务结算参数无效');
      const resultJson = encode(result);
      const errorJson = encode(error);
      return transaction(() => {
        const row = byId.get(id);
        if (!row) fail(404, '模型任务不存在');
        if (row.state === state) return toJob(row);
        if (row.state === 'succeeded' || row.state === 'failed') fail(409, '模型任务已结算');
        return toJob(update.get(state, resultJson, errorJson, Date.now(), id));
      });
    },
  };
}
