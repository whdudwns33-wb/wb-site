// 2026-12-02: 업무지시서 QR · 개인 링크 연결 중단(WB_TASK_QR_DISABLED). 컨설팅 학생 링크는 그대로.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker-core.js';

class Statement {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  first() { return this.db.prepare(this.sql).get(...this.args) || null; }
  all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  run() { return { meta: { changes: Number(this.db.prepare(this.sql).run(...this.args).changes || 0) } }; }
}
function db() {
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE staff (app TEXT, id TEXT, owner TEXT, data TEXT, updated_at INTEGER, srv_at INTEGER, PRIMARY KEY (app, id));
    CREATE TABLE tokens (app TEXT, token TEXT, staff_id TEXT, created_at INTEGER, revoked INTEGER DEFAULT 0, PRIMARY KEY (app, token));
    CREATE TABLE bootstrap_codes (app TEXT, code_hash TEXT, staff_id TEXT, created_at INTEGER, expires_at INTEGER, consumed_at INTEGER, revoked INTEGER DEFAULT 0, PRIMARY KEY (app, code_hash));`);
  for (const app of ['task', 'consult']) d.prepare('INSERT INTO staff VALUES(?,?,?,?,1,1)').run(app, 'person-1', 'person-1', JSON.stringify({ id: 'person-1', name: '사람' }));
  return { prepare: sql => new Statement(d, sql), batch: list => list.map(s => s.run()), d };
}
async function post(database, app, path, body, flag) {
  const response = await worker.fetch(new Request('https://worker.example' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app, ...body })
  }), { DB: database, TASK_ADMIN_SECRET: 'task-secret', CONSULT_ADMIN_SECRET: 'consult-secret', WB_TASK_QR_DISABLED: flag });
  return { status: response.status, body: await response.json() };
}

test('task QR and personal link issuing and connecting stop when the switch is on', async () => {
  const database = db();
  const admin = { mode: 'admin', secret: 'task-secret' };
  for (const [path, body] of [['/bootstrap', { auth: admin, staffId: 'person-1' }], ['/exchange', { staffId: 'person-1', code: 'a'.repeat(48) }], ['/handoff', { auth: { mode: 'person', id: 'person-1', token: 'x' } }], ['/token', { auth: admin, staffId: 'person-1' }]]) {
    const result = await post(database, 'task', path, body, 'true');
    assert.equal(result.status, 410, path);
    assert.equal(result.body.code, 'TASK_QR_DISABLED');
  }
  assert.equal(database.d.prepare('SELECT COUNT(*) AS n FROM bootstrap_codes').get().n, 0);
  assert.equal(database.d.prepare('SELECT COUNT(*) AS n FROM tokens').get().n, 0);
});

test('consult student links and the switch-off path keep working', async () => {
  const database = db();
  assert.equal((await post(database, 'consult', '/bootstrap', { auth: { mode: 'admin', secret: 'consult-secret' }, staffId: 'person-1' }, 'true')).status, 200);
  assert.equal((await post(database, 'task', '/bootstrap', { auth: { mode: 'admin', secret: 'task-secret' }, staffId: 'person-1' }, 'false')).status, 200);
});

test('production config turns the switch on', () => {
  assert.match(readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8'), /^WB_TASK_QR_DISABLED = "true"$/m);
});
