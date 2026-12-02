import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleStudentLogin, handleStudentAccount } from './consult-student-login.js';

class Statement {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  first() { return this.db.prepare(this.sql).get(...this.args) || null; }
  all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  run() { return { meta: { changes: Number(this.db.prepare(this.sql).run(...this.args).changes) } }; }
}
function fixture() {
  const db = new DatabaseSync(':memory:');
  for (const name of ['033_consult_admin_accounts.sql', '088_consult_manager_accounts.sql', '097_consult_student_logins.sql']) {
    db.exec(readFileSync(new URL('./migrations/' + name, import.meta.url), 'utf8'));
  }
  db.prepare("INSERT INTO admin_accounts VALUES('consult','director','s','h',100000,0,0,0)").run();
  const env = { DB: { prepare: sql => new Statement(db, sql) } };
  const active = new Set(['student-a', 'student-b']);
  const issued = [];
  const deps = {
    activeStudent: async id => active.has(id),
    previousTokenHash: async () => '',
    issueDeviceToken: async id => { issued.push(id); if (deps.onIssue) await deps.onIssue(id); return json({ ok: true, token: 'device-' + id, staffId: id, expiresAt: 1 }); },
    revokeDeviceToken: async token => issued.push('revoked:' + token),
    revokeStoredToken: async hash => issued.push('revoked-old:' + hash)
  };
  return { db, env, deps, issued, active };
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const director = { scope: 'all' };
async function call(fn, ...args) { const r = await fn(...args); return { status: r.status, data: await r.json() }; }
async function withNow(value, fn) {
  const original = Date.now; Date.now = () => value;
  try { return await fn(); } finally { Date.now = original; }
}
const now = Date.parse('2026-12-02T10:00:00+09:00');

test('director creates a student id, student changes 0000 and gets a device token', async () => {
  const f = fixture();
  await withNow(now, async () => {
    const login = body => call(handleStudentLogin, f.env, 'consult', body, '*', json, f.deps);
    const account = body => call(handleStudentAccount, f.env, 'consult', body, '*', json, director, f.deps);
    assert.equal((await account({ action: 'set', studentId: 'student-a', loginId: ' 홍길동01 ' })).status, 200);
    assert.equal((await account({ action: 'set', studentId: 'student-b', loginId: '홍길동01' })).data.code, 'LOGIN_ID_TAKEN');
    assert.equal((await account({ action: 'set', studentId: 'student-b', loginId: 'DIRECTOR' })).data.code, 'LOGIN_ID_TAKEN');
    assert.deepEqual((await login({ action: 'login', loginId: '홍길동01', password: '0000' })).data, { ok: true, mustChange: true });
    assert.equal(f.issued.length, 0);
    assert.equal((await login({ action: 'change_password', loginId: '홍길동01', password: '0000', newPassword: 'short' })).status, 400);
    const changed = await login({ action: 'change_password', loginId: '홍길동01', password: '0000', newPassword: 'new-password-1' });
    assert.equal(changed.data.token, 'device-student-a');
    assert.equal((await login({ action: 'login', loginId: '홍길동01', password: '0000' })).status, 401);
    assert.equal((await login({ action: 'login', loginId: '홍길동01', password: 'new-password-1' })).data.staffId, 'student-a');
    f.active.delete('student-a');
    assert.equal((await login({ action: 'login', loginId: '홍길동01', password: 'new-password-1' })).status, 401);
  });
});

test('initial password expires after 3 days, five failures lock, and only the director manages ids', async () => {
  const f = fixture();
  const login = body => call(handleStudentLogin, f.env, 'consult', body, '*', json, f.deps);
  await withNow(now, () => call(handleStudentAccount, f.env, 'consult', { action: 'set', studentId: 'student-a', loginId: 'kid' }, '*', json, director, f.deps));
  await withNow(now + 3 * 24 * 60 * 60 * 1000 + 1, async () => {
    assert.equal((await login({ action: 'login', loginId: 'kid', password: '0000' })).data.code, 'INITIAL_EXPIRED');
    for (let i = 0; i < 5; i++) await login({ action: 'login', loginId: 'kid', password: 'wrong' });
    assert.equal((await login({ action: 'login', loginId: 'kid', password: '0000' })).status, 429);
    await call(handleStudentAccount, f.env, 'consult', { action: 'reset', studentId: 'student-a' }, '*', json, director, f.deps);
    assert.equal((await login({ action: 'login', loginId: 'kid', password: '0000' })).data.mustChange, true);
  });
  const denied = await call(handleStudentAccount, f.env, 'consult', { action: 'list' }, '*', json, { scope: 'manager' }, f.deps);
  assert.equal(denied.status, 403);
});

test('097 migration is additive and mirrored in the canonical schema', () => {
  const migration = readFileSync(new URL('./migrations/097_consult_student_logins.sql', import.meta.url), 'utf8');
  assert.ok(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').includes(migration));
  assert.doesNotMatch(migration, /\b(?:DELETE|DROP|UPDATE|ALTER)\b/i);
});

test('a director reset during login undoes the new device token', async () => {
  const f = fixture();
  await withNow(now, async () => {
    await call(handleStudentAccount, f.env, 'consult', { action: 'set', studentId: 'student-a', loginId: 'kid' }, '*', json, director, f.deps);
    await call(handleStudentLogin, f.env, 'consult', { action: 'change_password', loginId: 'kid', password: '0000', newPassword: 'first-password' }, '*', json, f.deps);
    f.deps.previousTokenHash = async () => 'old-device-hash';
    f.deps.onIssue = () => call(handleStudentAccount, f.env, 'consult', { action: 'reset', studentId: 'student-a' }, '*', json, director, f.deps);
    const raced = await call(handleStudentLogin, f.env, 'consult', { action: 'login', loginId: 'kid', password: 'first-password' }, '*', json, f.deps);
    assert.equal(raced.data.code, 'LOGIN_RETRY');
    assert.equal(f.issued.at(-1), 'revoked:device-student-a');
    assert.equal(f.issued.includes('revoked-old:old-device-hash'), false); // 기존 기기 연결은 남는다
  });
});
