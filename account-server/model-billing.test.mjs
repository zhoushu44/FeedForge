import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { modelAvailableBalanceSql, openModelBilling } from './model-billing.mjs';

const user = 'alice';
const input = (request_id, points = 70) => ({ request_id, points, kind: 'image', fingerprint: 'digest' });
const connect = file => {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  return db;
};
const available = (db, id = user) => db.prepare(`SELECT ${modelAvailableBalanceSql} AS points FROM users WHERE id=?`).get(id).points;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'model-billing-'));
  const file = join(dir, 'test.sqlite');
  const connections = [];
  t.after(() => {
    for (const db of connections.reverse()) db.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const open = () => {
    const db = connect(file);
    connections.push(db);
    return db;
  };
  const db = open();
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE ledger(user_id TEXT REFERENCES users(id), delta INTEGER NOT NULL CHECK(delta>0));
    CREATE TABLE admin_point_adjustments(user_id TEXT REFERENCES users(id), delta INTEGER NOT NULL);
    INSERT INTO users(id) VALUES ('alice'),('bob');
    INSERT INTO ledger VALUES ('alice',110),('bob',100);
    INSERT INTO admin_point_adjustments VALUES ('alice',5),('alice',-15);`);
  return { file, db, open, billing: openModelBilling(db) };
}

if (!isMainThread) {
  const { file, gate, action, request_id } = workerData;
  const db = connect(file);
  let outcome;
  try {
    const billing = openModelBilling(db);
    parentPort.postMessage('ready');
    Atomics.wait(new Int32Array(gate), 0, 0, 5000);
    if (action === 'debit') {
      // Simulate the existing admin debit transaction using the shared guard.
      db.exec('BEGIN IMMEDIATE');
      if (available(db) < 70) {
        db.exec('ROLLBACK');
        outcome = { status: 409 };
      } else {
        db.prepare('INSERT INTO admin_point_adjustments VALUES (?,-70)').run(user);
        db.exec('COMMIT');
        outcome = { debited: true };
      }
    } else {
      const { job, created } = billing.reserve(user, input(request_id));
      outcome = { id: job.id, created };
    }
  } catch (err) {
    if (!err.status) throw err;
    outcome = { status: err.status };
  } finally { db.close(); }
  parentPort.postMessage(outcome);
}

async function race(file, ...actions) {
  const gate = new SharedArrayBuffer(4);
  const workers = actions.map(action => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { file, gate, ...action } });
    let markReady;
    const ready = new Promise(resolve => { markReady = resolve; });
    const result = new Promise((resolve, reject) => {
      worker.on('message', value => { if (value === 'ready') markReady(); else resolve(value); });
      worker.on('error', reject);
      worker.on('exit', code => reject(new Error(`Worker exited before returning a result (${code})`)));
    });
    return { worker, ready, result };
  });
  const results = Promise.all(workers.map(w => w.result));
  try {
    await Promise.race([Promise.all(workers.map(w => w.ready)), results]);
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    return await results;
  } finally { await Promise.all(workers.map(w => w.worker.terminate())); }
}

if (isMainThread) {
  test('owner-scoped reservation is durable and cannot dispatch again after reopening', t => {
    const { billing, open, db } = fixture(t);
    const first = billing.reserve(user, input('r1'));
    assert.equal(first.created, true);
    assert.equal(first.job.state, 'running');
    assert.equal(first.job.user_id, user);
    assert.equal(first.job.fingerprint, undefined);
    const next = openModelBilling(open());
    assert.deepEqual(next.reserve(user, input('r1')), { job: first.job, created: false });
    assert.deepEqual(next.get(user, first.job.id), first.job);
    assert.equal(next.get('bob', first.job.id), undefined);
    assert.equal(next.get(user, 'does-not-exist'), undefined);
    for (const patch of [{ points: 69 }, { fingerprint: 'another' }, { kind: 'video' }]) {
      assert.throws(() => next.reserve(user, { ...input('r1'), ...patch }), { status: 409 });
    }
    assert.notEqual(next.reserve('bob', input('r1')).job.id, first.job.id);
    assert.equal(available(db), 30);
  });

  test('charges once on success, releases on failure, retains ambiguous holds for review', t => {
    const { billing, db, open } = fixture(t);
    const hold = billing.reserve(user, input('review', 60)).job;
    const refund = billing.reserve(user, input('fail', 40)).job;
    assert.equal(available(db), 0);
    assert.throws(() => billing.reserve(user, input('not-yet', 1)), { status: 402 });
    const review = billing.settle(hold.id, { state: 'review', error: { code: 'timeout' } });
    assert.deepEqual(review.error, { code: 'timeout' });
    assert.equal(available(db), 0);
    billing.settle(refund.id, { state: 'failed', error: 'rejected' });
    assert.equal(available(db), 40);
    const next = openModelBilling(open());
    assert.deepEqual(next.reserve(user, input('review', 60)), { job: review, created: false });
    assert.equal(next.reserve(user, input('fail', 40)).created, false);
    const settled = next.settle(hold.id, { state: 'succeeded', result: { count: 1 } });
    assert.deepEqual(settled.result, { count: 1 });
    assert.equal(settled.error, null);
    assert.deepEqual(billing.settle(hold.id, { state: 'succeeded', result: { count: 99 } }), settled);
    assert.throws(() => billing.settle(hold.id, { state: 'failed' }), { status: 409 });
    assert.throws(() => billing.settle(refund.id, { state: 'succeeded' }), { status: 409 });
    assert.equal(available(db), 40);
    assert.equal(billing.reserve(user, input('not-yet', 40)).created, true);
    assert.equal(available(db), 0);
  });

  test('validates amounts and preserves the exact safe-integer boundary', t => {
    const { billing, db } = fixture(t);
    for (const invalid of [-1, 1.2, NaN, Infinity, '1', 1n, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => billing.reserve(user, input('amount', invalid)), { status: 400 });
    }
    // 0 点是合法价格：免费能力（对话）不冻结也不扣，余额再少也放行。
    const free = billing.reserve(user, input('free-job', 0));
    assert.equal(free.created, true);
    assert.equal(free.job.points, 0);
    assert.throws(() => billing.reserve('ghost', input('amount', 1)), { status: 404 });
    assert.throws(() => billing.settle('missing', { state: 'succeeded' }), { status: 404 });
    assert.equal(available(db), 100);
    assert.throws(() => billing.reserve(user, input('amount', 101)), { status: 402 });
    const max = Number.MAX_SAFE_INTEGER;
    db.prepare('INSERT INTO ledger VALUES (?,?)').run(user, max - 100);
    assert.equal(billing.reserve(user, input('amount', max)).job.points, max);
    assert.equal(available(db), 0);
  });

  test('concurrent distinct requests cannot both spend the same points', async t => {
    const { file, db } = fixture(t);
    const results = await race(file, { request_id: 'left' }, { request_id: 'right' });
    assert.equal(results.filter(r => r.created).length, 1);
    assert.equal(results.filter(r => r.status === 402).length, 1);
    assert.equal(available(db), 30);
  });

  test('concurrent copies of one request get one dispatch grant', async t => {
    const { file, db } = fixture(t);
    const results = await race(file, { request_id: 'same' }, { request_id: 'same' });
    assert.equal(results.filter(r => r.created === true).length, 1);
    assert.equal(results.filter(r => r.created === false).length, 1);
    assert.equal(results[0].id, results[1].id);
    assert.equal(available(db), 30);
  });

  test('concurrent guarded admin debit and reservation cannot overspend', async t => {
    const { file, db } = fixture(t);
    const [hold, debit] = await race(file, { request_id: 'hold' }, { action: 'debit' });
    if (hold.created) assert.equal(debit.status, 409);
    else {
      assert.equal(hold.status, 402);
      assert.equal(debit.debited, true);
    }
    assert.equal(available(db), 30);
  });
}
