// 실제 Worker 교환 경로(/student-login → 1회용 code → /exchange 배치)를 지나는 학생 로그인 회귀 검사.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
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
class TestD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(`
      CREATE TABLE staff (app TEXT NOT NULL, id TEXT NOT NULL, owner TEXT, data TEXT NOT NULL,
        updated_at INTEGER NOT NULL, srv_at INTEGER NOT NULL, PRIMARY KEY (app, id));
      CREATE TABLE tokens (app TEXT NOT NULL, token TEXT NOT NULL, staff_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (app, token));
      CREATE TABLE bootstrap_codes (app TEXT NOT NULL, code_hash TEXT NOT NULL, staff_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER,
        revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (app, code_hash));`);
    for (const name of ['033_consult_admin_accounts.sql', '088_consult_manager_accounts.sql', '097_consult_student_logins.sql']) {
      this.db.exec(readFileSync(new URL('./migrations/' + name, import.meta.url), 'utf8'));
    }
    this.afterBatch = null;
  }
  prepare(sql) { return new Statement(this.db, sql); }
  batch(statements) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map(statement => statement.run());
      this.db.exec('COMMIT');
      if (this.afterBatch) { const hook = this.afterBatch; this.afterBatch = null; hook(); }
      return results;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
const env = db => ({ DB: db, CONSULT_ADMIN_SECRET: 'consult-secret' });
async function post(db, path, body) {
  const response = await worker.fetch(new Request('https://worker.example' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app: 'consult', ...body })
  }), env(db));
  return { status: response.status, body: await response.json() };
}
const director = { mode: 'admin', secret: 'consult-secret' };
const sha = value => createHash('sha256').update(value).digest('hex');
const alive = (db, token) => db.db.prepare('SELECT revoked FROM tokens WHERE token=?').get('sha256:' + sha(token)).revoked === 0;

test('a student login that loses a race with a director reset keeps every existing device', async () => {
  const db = new TestD1();
  const now = Date.now();
  db.db.prepare('INSERT INTO staff VALUES(?,?,?,?,?,?)').run('consult', 'student-a', 'student-a', JSON.stringify({ id: 'student-a', name: '학생' }), now, now);
  assert.equal((await post(db, '/student-account', { auth: director, action: 'set', studentId: 'student-a', loginId: 'kid' })).status, 200);
  const first = await post(db, '/student-login', { action: 'change_password', loginId: 'kid', password: '0000', newPassword: 'first-password' });
  assert.equal(first.status, 200);
  const others = [];
  for (let i = 0; i < 2; i++) {
    const code = (await post(db, '/bootstrap', { auth: director, staffId: 'student-a' })).body.code;
    others.push((await post(db, '/exchange', { staffId: 'student-a', code })).body.token);
  }
  // 같은 기기(first)에서 다시 로그인하는 동안, 비밀번호 확인 뒤·교환 전에 원장이 다시 설정한 상황
  const original = db.batch.bind(db);
  db.batch = statements => { db.batch = original; db.db.prepare("UPDATE consult_student_logins SET revision=revision+1 WHERE student_id='student-a'").run(); return original(statements); };
  const raced = await post(db, '/student-login', { action: 'login', loginId: 'kid', password: 'first-password', previousTokenHashes: [sha(first.body.token)] });
  assert.equal(raced.body.code, 'LOGIN_RETRY');
  for (const token of [first.body.token, ...others]) assert.equal(alive(db, token), true);

  db.db.prepare("UPDATE consult_student_logins SET revision=revision-1 WHERE student_id='student-a'").run();
  const again = await post(db, '/student-login', { action: 'login', loginId: 'kid', password: 'first-password', previousTokenHashes: [sha(first.body.token)] });
  assert.equal(again.status, 200);
  assert.equal(alive(db, first.body.token), false); // 같은 기기의 예전 연결만 바뀐다
  for (const token of [again.body.token, ...others]) assert.equal(alive(db, token), true);
});

test('a new-device student login that loses a race with a reset does not evict any of the three devices', async () => {
  const db = new TestD1();
  const now = Date.now();
  db.db.prepare('INSERT INTO staff VALUES(?,?,?,?,?,?)').run('consult', 'student-a', 'student-a', JSON.stringify({ id: 'student-a', name: '학생' }), now, now);
  await post(db, '/student-account', { auth: director, action: 'set', studentId: 'student-a', loginId: 'kid' });
  const devices = [(await post(db, '/student-login', { action: 'change_password', loginId: 'kid', password: '0000', newPassword: 'first-password' })).body.token];
  for (let i = 0; i < 2; i++) {
    const code = (await post(db, '/bootstrap', { auth: director, staffId: 'student-a' })).body.code;
    devices.push((await post(db, '/exchange', { staffId: 'student-a', code })).body.token);
  }
  // 비밀번호 확인 뒤, 교환 전에 원장이 재설정한 상황: 교환 트랜잭션이 아무것도 바꾸지 않아야 한다.
  const original = db.batch.bind(db);
  db.batch = statements => { db.batch = original; db.db.prepare("UPDATE consult_student_logins SET revision=revision+1 WHERE student_id='student-a'").run(); return original(statements); };
  const raced = await post(db, '/student-login', { action: 'login', loginId: 'kid', password: 'first-password' });
  assert.equal(raced.body.code, 'LOGIN_RETRY');
  for (const token of devices) assert.equal(alive(db, token), true);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE staff_id='student-a' AND revoked=0").get().n, 3);
});

test('a reset that lands after the exchange committed counts as a reset after login', async () => {
  const db = new TestD1();
  const now = Date.now();
  db.db.prepare('INSERT INTO staff VALUES(?,?,?,?,?,?)').run('consult', 'student-a', 'student-a', JSON.stringify({ id: 'student-a', name: '학생' }), now, now);
  await post(db, '/student-account', { auth: director, action: 'set', studentId: 'student-a', loginId: 'kid' });
  const existing = (await post(db, '/student-login', { action: 'change_password', loginId: 'kid', password: '0000', newPassword: 'first-password' })).body.token;
  db.afterBatch = () => db.db.prepare("UPDATE consult_student_logins SET revision=revision+1 WHERE student_id='student-a'").run();
  const done = await post(db, '/student-login', { action: 'login', loginId: 'kid', password: 'first-password' });
  assert.equal(done.status, 200); // 로그인은 이미 끝났다. 재설정은 기존 기기 연결을 끊지 않는 규칙 그대로.
  assert.equal(alive(db, done.body.token), true);
  assert.equal(alive(db, existing), true); // 기존 기기도 그대로
});

test('another student\'s unsent records stop the login before any device changes', async () => {
  const db = new TestD1();
  const now = Date.now();
  db.db.prepare('INSERT INTO staff VALUES(?,?,?,?,?,?)').run('consult', 'student-a', 'student-a', JSON.stringify({ id: 'student-a', name: '학생' }), now, now);
  await post(db, '/student-account', { auth: director, action: 'set', studentId: 'student-a', loginId: 'kid' });
  const refused = await post(db, '/student-login', { action: 'change_password', loginId: 'kid', password: '0000', newPassword: 'first-password', expectStudentId: 'student-b' });
  assert.equal(refused.body.code, 'UNSENT_OTHER_ACCOUNT');
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM tokens").get().n, 0);
  assert.equal(db.db.prepare("SELECT must_change FROM consult_student_logins").get().must_change, 1); // 비밀번호도 안 바뀜
});
