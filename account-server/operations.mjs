import { modelAvailableBalanceSql } from './model-billing.mjs';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const isId = value => typeof value === 'string' && uuid.test(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const reasons = ['manual_credit','manual_debit','correction','support','promotion'];
const kinds = ['soutui','buyer_show','material','scene','video','cleanup','other'];
const statuses = ['queued','running','succeeded','failed','cancelled','skipped'];
const stages = ['start','prepare','generate','upload','publish','finish'];
const errors = ['network','timeout','auth','quota','validation','provider','cancelled','unknown'];
const adjustmentKeys = ['user_id','request_id','delta','reason'];
const eventKeys = ['task_id','event_id','seq','kind','status','stage','error_code','duration_ms'];
const hasOnly = (input, allowed) => input !== null && typeof input === 'object' && !Array.isArray(input)
  && Object.keys(input).every(key => allowed.includes(key));
function pageInteger(value, fallback, min, max) {
  if (value == null) return fallback;
  if (typeof value === 'string' && /^\d{1,7}$/.test(value)) value = Number(value);
  if (!integer(value, min, max)) fail(400, '分页参数无效');
  return value;
}
function page({ limit, offset } = {}, select) {
  limit = pageInteger(limit, 50, 1, 100);
  offset = pageInteger(offset, 0, 0, 1_000_000);
  const rows = select(limit + 1, offset);
  const next = offset + limit;
  return { items: rows.slice(0,limit), limit, offset, next_offset: rows.length > limit && next <= 1_000_000 ? next : null };
}

// The caller must supply the account store's DatabaseSync after installing its schema.
// Authenticated identities are provided by the caller; no role or ownership comes from the request payload.
export function openOperations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admins (
      user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS admin_point_adjustments (
      id INTEGER PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      actor_user_id TEXT NOT NULL REFERENCES users(id),
      request_id TEXT NOT NULL,
      delta INTEGER NOT NULL CHECK(delta BETWEEN -1000000 AND 1000000 AND delta <> 0),
      reason TEXT NOT NULL CHECK(reason IN ('${reasons.join("','")}')),
      created INTEGER NOT NULL,
      balance_points INTEGER NOT NULL CHECK(balance_points >= 0),
      UNIQUE(actor_user_id, request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS admin_point_adjustments_user ON admin_point_adjustments(user_id, id DESC);
    CREATE TABLE IF NOT EXISTS operation_tasks (
      user_id TEXT NOT NULL REFERENCES users(id),
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('${kinds.join("','")}')),
      seq INTEGER NOT NULL CHECK(seq BETWEEN 0 AND 9999),
      status TEXT NOT NULL CHECK(status IN ('${statuses.join("','")}')),
      stage TEXT CHECK(stage IN ('${stages.join("','")}')),
      error_code TEXT CHECK(error_code IN ('${errors.join("','")}')),
      duration_ms INTEGER CHECK(duration_ms BETWEEN 0 AND 86400000),
      event_count INTEGER NOT NULL CHECK(event_count BETWEEN 1 AND 10000),
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY(user_id, task_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS operation_tasks_user ON operation_tasks(user_id, updated DESC, task_id);
    CREATE INDEX IF NOT EXISTS operation_tasks_recent ON operation_tasks(updated DESC, user_id, task_id);
    CREATE TABLE IF NOT EXISTS operation_task_events (
      user_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK(seq BETWEEN 0 AND 9999),
      status TEXT NOT NULL CHECK(status IN ('${statuses.join("','")}')),
      stage TEXT CHECK(stage IN ('${stages.join("','")}')),
      error_code TEXT CHECK(error_code IN ('${errors.join("','")}')),
      duration_ms INTEGER CHECK(duration_ms BETWEEN 0 AND 86400000),
      created INTEGER NOT NULL,
      PRIMARY KEY(user_id, event_id),
      UNIQUE(user_id, task_id, seq),
      FOREIGN KEY(user_id, task_id) REFERENCES operation_tasks(user_id, task_id)
    ) STRICT;
  `);
  // Same expression as the account view and the model billing reservation guard,
  // so an administrator can never debit points that a running job holds.
  const balanceSql = modelAvailableBalanceSql;
  const userExists = db.prepare('SELECT 1 FROM users WHERE id=?');
  const admin = db.prepare('SELECT 1 FROM admins WHERE user_id=?');
  const accountBalance = db.prepare(`SELECT ${balanceSql} AS balance_points FROM users WHERE id=?`);
  const adjustmentBalance = db.prepare('SELECT COALESCE(SUM(delta),0) AS balance FROM admin_point_adjustments WHERE user_id=?');
  const listUsers = db.prepare(`SELECT id,account,account AS email,account AS display_name,${balanceSql} AS balance_points,
    shop_id,shop_nick,shop_bound_at,
    EXISTS(SELECT 1 FROM admins WHERE user_id=users.id) AS is_admin
    FROM users ORDER BY account LIMIT ? OFFSET ?`);
  const adjustmentFields = 'id,user_id,actor_user_id,request_id,delta,reason,created,balance_points';
  const readAdjustment = db.prepare(`SELECT ${adjustmentFields} FROM admin_point_adjustments WHERE actor_user_id=? AND request_id=?`);
  const insertAdjustment = db.prepare(`INSERT INTO admin_point_adjustments(user_id,actor_user_id,request_id,delta,reason,created,balance_points)
    VALUES(?,?,?,?,?,?,?) RETURNING ${adjustmentFields}`);
  const adjustmentList = db.prepare(`SELECT ${adjustmentFields} FROM admin_point_adjustments ORDER BY id DESC LIMIT ? OFFSET ?`);
  const adjustmentUserList = db.prepare(`SELECT ${adjustmentFields} FROM admin_point_adjustments WHERE user_id=? ORDER BY id DESC LIMIT ? OFFSET ?`);
  const taskFields = 'task_id,kind,seq,status,stage,error_code,duration_ms,event_count,created,updated';
  const readTask = db.prepare(`SELECT ${taskFields} FROM operation_tasks WHERE user_id=? AND task_id=?`);
  const taskList = db.prepare(`SELECT ${taskFields} FROM operation_tasks WHERE user_id=? ORDER BY updated DESC,task_id LIMIT ? OFFSET ?`);
  const allTasks = db.prepare(`SELECT user_id,${taskFields} FROM operation_tasks ORDER BY updated DESC,user_id,task_id LIMIT ? OFFSET ?`);
  const insertTask = db.prepare(`INSERT INTO operation_tasks(user_id,task_id,kind,seq,status,stage,error_code,duration_ms,event_count,created,updated)
    VALUES(?,?,?,?,?,?,?,?,1,?,?)`);
  const advanceTask = db.prepare(`UPDATE operation_tasks SET seq=?,status=?,stage=?,error_code=?,duration_ms=?,event_count=event_count+1,updated=?
    WHERE user_id=? AND task_id=?`);
  const countTaskEvent = db.prepare('UPDATE operation_tasks SET event_count=event_count+1 WHERE user_id=? AND task_id=?');
  const eventFields = 'task_id,event_id,seq,status,stage,error_code,duration_ms,created';
  const readEvent = db.prepare(`SELECT ${eventFields} FROM operation_task_events WHERE user_id=? AND event_id=?`);
  const readSequence = db.prepare('SELECT 1 FROM operation_task_events WHERE user_id=? AND task_id=? AND seq=?');
  const eventList = db.prepare(`SELECT ${eventFields} FROM operation_task_events WHERE user_id=? AND task_id=? ORDER BY seq DESC LIMIT ? OFFSET ?`);
  const insertEvent = db.prepare(`INSERT INTO operation_task_events(user_id,task_id,event_id,seq,status,stage,error_code,duration_ms,created)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  function transaction(run) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  function requireUser(id) {
    if (!isId(id)) fail(400,'用户编号无效');
    if (!userExists.get(id)) fail(404,'用户不存在');
  }
  const isAdmin = id => isId(id) && !!admin.get(id);

  return {
    isAdmin,
    adjustmentBalance: id => adjustmentBalance.get(id).balance,
    // 订单流水。q 支持邮箱、商户单号（request_id）与网关交易号（trade_no）的
    // 模糊匹配 —— 出现「网关扣了款、后台没有这笔」时，第一件事就是按单号找。
    listOrders(options = {}) {
      const q = typeof options.q === 'string' ? options.q.trim().slice(0, 120) : '';
      const status = ['pending', 'credited'].includes(options.status) ? options.status : null;
      const like = q ? `%${q}%` : null;
      const filters = [];
      const args = [];
      if (status) { filters.push('o.status=?'); args.push(status); }
      if (like) { filters.push('(u.account LIKE ? OR o.request_id LIKE ? OR o.trade_no LIKE ?)'); args.push(like, like, like); }
      const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
      return page(options, (limit, offset) => db.prepare(`SELECT o.id,o.request_id,o.pack,o.amount_fen,o.points,o.status,
        o.created,o.credited,o.pay_type,o.trade_no,u.account AS email
        FROM orders o JOIN users u ON u.id=o.user_id ${where}
        ORDER BY o.created DESC, o.rowid DESC LIMIT ? OFFSET ?`).all(...args, limit, offset));
    },
    // 网关已经扣款、异步通知却丢了（或通知验签失败）：管理员对过支付宝账单后把
    // 这笔「待支付」订单结清。幂等 —— 已经是「已到账」的直接返回 duplicate，
    // 不会重复加点；点数照订单原文记入，不接受手填点数。
    settleOrder(actor, input) {
      if (!isAdmin(actor)) fail(403,'需要管理员权限');
      if (!hasOnly(input, ['order_id','trade_no'])) fail(400,'补单参数无效');
      if (!isId(input.order_id)) fail(400,'订单编号无效');
      let tradeNo = null;
      if (input.trade_no !== undefined && input.trade_no !== '') {
        if (typeof input.trade_no !== 'string' || !/^[A-Za-z0-9._~+-]{1,64}$/.test(input.trade_no)) fail(400,'网关交易号无效');
        tradeNo = input.trade_no;
      }
      return transaction(() => {
        const order = db.prepare('SELECT id,user_id,points,status,trade_no FROM orders WHERE id=?').get(input.order_id);
        if (!order) fail(404,'订单不存在');
        if (order.status === 'credited') return { duplicate: true, order };
        const now = Date.now();
        db.prepare('INSERT INTO ledger(user_id,order_id,delta,created) VALUES(?,?,?,?)').run(order.user_id, order.id, order.points, now);
        const updated = db.prepare(`UPDATE orders SET status='credited', credited=?,
          trade_no=COALESCE(?,trade_no) WHERE id=? AND status='pending'`).run(now, tradeNo, order.id);
        if (updated.changes !== 1) fail(409,'订单状态已变化，刷新后再试');
        console.log(`[admin] 补单 actor=${actor} order=${order.id} user=${order.user_id} points=${order.points} trade_no=${tradeNo ?? order.trade_no ?? '-'}`);
        return { duplicate: false, order: { ...order, status: 'credited', credited: now, trade_no: tradeNo ?? order.trade_no } };
      });
    },
  listUsers(options) {
      return page(options, (limit, offset) => listUsers.all(limit,offset).map(row => ({ ...row, is_admin: !!row.is_admin })));
    },
    listAdjustments(options = {}) {
      const { user_id } = options;
      if (user_id != null) requireUser(user_id);
      return page(options, (limit, offset) => user_id == null ? adjustmentList.all(limit,offset) : adjustmentUserList.all(user_id,limit,offset));
    },
    adjustPoints(actor, input) {
      if (!isAdmin(actor)) fail(403,'需要管理员权限');
      if (!hasOnly(input, adjustmentKeys) || !isId(input.user_id) || !isId(input.request_id) || !reasons.includes(input.reason)
          || !integer(input.delta,-1_000_000,1_000_000) || input.delta === 0) fail(400,'调账参数无效');
      const { user_id, request_id, delta, reason } = input;
      return transaction(() => {
        if (!isAdmin(actor)) fail(403,'需要管理员权限');
        const prior = readAdjustment.get(actor,request_id);
        if (prior) {
          if (prior.user_id !== user_id || prior.delta !== delta || prior.reason !== reason) fail(409,'请求编号已用于其他调账');
          return { duplicate: true, adjustment: prior };
        }
        const account = accountBalance.get(user_id);
        if (!account) fail(404,'用户不存在');
        const balance = account.balance_points + delta;
        if (!Number.isSafeInteger(balance) || balance < 0) fail(409,'调账后余额不能低于零或超出可用范围');
        return { duplicate: false, adjustment: insertAdjustment.get(user_id,actor,request_id,delta,reason,Date.now(),balance) };
      });
    },
    listAllTasks(options) {
      return page(options, (limit, offset) => allTasks.all(limit,offset));
    },
    listTasks(user, options) {
      requireUser(user);
      return page(options, (limit, offset) => taskList.all(user,limit,offset));
    },
    listTaskEvents(user, taskId, options) {
      requireUser(user);
      if (!isId(taskId)) fail(400,'任务编号无效');
      if (!readTask.get(user,taskId)) fail(404,'任务不存在');
      return page(options, (limit, offset) => eventList.all(user,taskId,limit,offset));
    },
    ingestTaskEvent(user, input) {
      requireUser(user);
      if (!hasOnly(input, eventKeys) || !isId(input.task_id) || !isId(input.event_id) || !integer(input.seq,0,9999)
          || !kinds.includes(input.kind) || !statuses.includes(input.status)
          || (input.stage != null && !stages.includes(input.stage))
          || (input.error_code != null && !errors.includes(input.error_code))
          || (input.duration_ms != null && !integer(input.duration_ms,0,86_400_000))) fail(400,'任务事件参数无效');
      const { task_id, event_id, seq, kind, status } = input;
      const stage = input.stage ?? null, error = input.error_code ?? null, duration = input.duration_ms ?? null;
      return transaction(() => {
        const task = readTask.get(user,task_id);
        if (task && task.kind !== kind) fail(409,'任务类型已固定');
        const prior = readEvent.get(user,event_id);
        if (prior) {
          if (prior.task_id !== task_id || prior.seq !== seq || prior.status !== status || prior.stage !== stage
              || prior.error_code !== error || prior.duration_ms !== duration) fail(409,'事件编号已用于其他事件');
          return { duplicate: true, task };
        }
        if (readSequence.get(user,task_id,seq)) fail(409,'该任务序号已有事件');
        const now = Date.now();
        if (!task) insertTask.run(user,task_id,kind,seq,status,stage,error,duration,now,now);
        else if (seq > task.seq) advanceTask.run(seq,status,stage,error,duration,Math.max(now,task.updated),user,task_id);
        else countTaskEvent.run(user,task_id); // Keep the summary on the highest sequence when delivery is out of order.
        insertEvent.run(user,task_id,event_id,seq,status,stage,error,duration,now);
        return { duplicate: false, task: readTask.get(user,task_id) };
      });
    },
  };
}
