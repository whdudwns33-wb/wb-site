import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from './worker.js';
import {
  deriveStaffPinHash, guardStaffWorkAccess, handleStaffProfile, handleStaffWorkSession,
  handleManagerInspectionSession, resolveManagerInspectionAuth, handleStaffLogin
} from './staff-work-login.js';
import { trimDevices } from './device-policy.js';

class Statement {
  constructor(db, sql) { this.db = db; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  first() { return this.db.prepare(this.sql).get(...this.args) || null; }
  all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  run() { return { meta: { changes: Number(this.db.prepare(this.sql).run(...this.args).changes) } }; }
}
class TestD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(`CREATE TABLE checks(app TEXT,k TEXT,owner TEXT,data TEXT,updated_at INTEGER,srv_at INTEGER,PRIMARY KEY(app,k));
      CREATE TABLE staff(app TEXT,id TEXT,data TEXT,PRIMARY KEY(app,id));
      CREATE TABLE tokens(app TEXT,token TEXT,staff_id TEXT,created_at INTEGER,revoked INTEGER);
      CREATE TABLE app_data_generations(app TEXT PRIMARY KEY,generation INTEGER);
      INSERT INTO app_data_generations VALUES('task',2);`);
    this.db.exec(readFileSync(new URL('./migrations/073_staff_work_login.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('./migrations/075_manager_inspection_sessions.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('./migrations/096_staff_login_id.sql', import.meta.url), 'utf8'));
    for (const id of ['teacher-a', 'teacher-b', 'manager-a']) {
      this.db.prepare('INSERT INTO staff VALUES(?,?,?)').run('task', id, JSON.stringify({ id, name: id }));
      this.db.prepare('INSERT INTO tokens VALUES(?,?,?,?,0)').run('task', 'device-' + id, id, Date.now());
    }
  }
  prepare(sql) { return new Statement(this.db, sql); }
  batch(statements) {
    this.db.exec('BEGIN');
    try { const results = statements.map(statement => statement.run()); this.db.exec('COMMIT'); return results; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
const pepper = 'synthetic-test-pepper-never-production-0123456789';
const pin = '4826';
const teacher = { id: 'teacher-a', scope: 'own' };
const manager = { id: 'manager-a', scope: 'all', role: 'manager' };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const now = Date.parse('2026-09-09T09:00:00+09:00');

async function fixture(extra = {}) {
  const DB = new TestD1();
  const env = { DB, WB_STAFF_WORK_LOGIN_ENABLED: 'true', WB_STAFF_PIN_PEPPER: pepper, TASK_MANAGER_STAFF_IDS: 'manager-a', ...extra };
  for (const id of ['teacher-a', 'manager-a']) {
    const salt = 'ab'.repeat(16);
    const pinHash = await deriveStaffPinHash(pin, salt, pepper);
    DB.db.prepare('INSERT INTO staff_private_profiles(app,staff_id,phone,login_enabled,pin_salt,pin_hash,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run('task', id, '010-0000-0000', 1, salt, pinHash, now);
  }
  return env;
}
async function withNow(value, fn) {
  const original = Date.now;
  Date.now = () => value;
  try { return await fn(); } finally { Date.now = original; }
}
function body(action, auth = teacher, extras = {}) {
  return { app: 'task', auth: { mode: 'person', id: auth.id, token: 'device-' + auth.id }, action, ...extras };
}
async function call(env, action, extras = {}, auth = teacher) {
  const input = body(action, auth, extras);
  const response = await handleStaffWorkSession(env, 'task', input, '*', auth, json);
  return { status: response.status, data: await response.json(), input };
}
async function gate(env, token, path = '/sync', auth = teacher, extra = {}) {
  const input = body('', auth, extra);
  input.auth.workSession = token || '';
  const response = await guardStaffWorkAccess(env, input, auth, path, '*', json);
  return response ? { status: response.status, data: await response.json() } : null;
}

test('login records server clock, binds opaque session to durable device, and logout preserves first punches', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    const status = await call(env, 'status');
    assert.equal(status.data.required, true);
    assert.equal(status.data.configured, true);
    assert.equal(status.data.active, false);
    assert.equal('phone' in status.data, false);
    assert.equal((await gate(env)).data.code, 'STAFF_WORK_LOGIN_REQUIRED');
    const first = await call(env, 'login', { pin, at: 1, date: '2000-01-01' });
    assert.equal(first.status, 200);
    assert.equal(first.data.attendance.record.at, now);
    assert.equal(first.data.expiresAt, Date.parse('2026-09-10T00:00:00+09:00'));
    assert.match(first.data.workSession, /^[a-f0-9]{64}$/);
    assert.equal(await gate(env, first.data.workSession), null);
    assert.equal((await gate(env, first.data.workSession, '/staff-attendance')).data.code, 'STAFF_WORK_LOGIN_REQUIRED');
    assert.equal((await gate(env, first.data.workSession, '/sync', teacher, { auth: { mode: 'person', id: teacher.id, token: 'another-device' } })).data.code, 'STAFF_WORK_LOGIN_REQUIRED');
    const rows = env.DB.db.prepare('SELECT * FROM staff_work_sessions').all();
    assert.notEqual(rows[0].token_hash, first.data.workSession);
    assert.notEqual(rows[0].device_hash, 'device-teacher-a');
    const request = { auth: { ...body('logout').auth, workSession: first.data.workSession } };
    const out = await withNow(now + 3600000, () => call(env, 'logout', request));
    assert.equal(out.status, 200);
    assert.equal(out.data.attendance.record.out, now + 3600000);
    assert.equal(out.data.active, false);
    const second = await withNow(now + 4000000, () => call(env, 'login', { pin }));
    assert.equal(second.status, 200);
    assert.equal(second.data.attendance.record.at, now);
    assert.equal(second.data.attendance.record.out, null);
    assert.equal(second.data.attendance.record.sessions.length, 2);
    const secondRequest = { auth: { ...body('logout').auth, workSession: second.data.workSession } };
    const secondOut = await withNow(now + 5000000, () => call(env, 'logout', secondRequest));
    assert.equal(secondOut.status, 200);
    assert.equal(secondOut.data.attendance.record.out, now + 5000000);
    assert.equal(secondOut.data.attendance.record.sessions.length, 2);
    const again = await withNow(now + 6000000, () => call(env, 'logout', secondRequest));
    assert.equal(again.data.attendance.record.out, now + 5000000);
    assert.equal((await gate(env, first.data.workSession)).data.code, 'STAFF_WORK_LOGIN_REQUIRED');
    assert.equal((await gate(env, second.data.workSession)).data.code, 'STAFF_WORK_LOGIN_REQUIRED');
    const third = await withNow(now + 7000000, () => call(env, 'login', { pin }));
    assert.equal(third.status, 200);
    assert.equal(third.data.attendance.record.sessions.length, 3);
    assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM tokens WHERE revoked=0').get().n, 3);
  });
});

test('manager/admin and non-enrolled teacher retain previous flow and feature flag permits additive rollout', async () => {
  const env = await fixture();
  for (const auth of [manager, { scope: 'all' }, { id: 'teacher-b', scope: 'own' }]) {
    const result = await call(env, 'status', {}, auth);
    assert.equal(result.status, 200);
    assert.equal(result.data.required, false);
    assert.equal(await gate(env, '', '/sync', auth), null);
  }
  env.WB_STAFF_WORK_LOGIN_ENABLED = 'false';
  env.DB.db.exec('DROP TABLE staff_private_profiles; DROP TABLE staff_work_sessions;');
  assert.equal((await call(env, 'status')).data.required, false);
  assert.equal(await gate(env), null);
  env.WB_STAFF_WORK_LOGIN_ENABLED = 'true';
  assert.equal((await gate(env)).status, 503);
  assert.equal((await call(env, 'status')).status, 503);
});

test('enrolled manager retains authority but must clock in before business and private profile access', async () => {
  const env = await fixture({ TASK_WORK_LOGIN_MANAGER_IDS_CONFIG: 'manager-a' });
  await withNow(now, async () => {
    const status = await call(env, 'status', {}, manager);
    assert.equal(status.data.authRole, 'manager');
    assert.equal(status.data.required, true);
    assert.equal(status.data.active, false);
    for (const path of ['/sync', '/staff-profile', '/search', '/curriculum']) {
      assert.equal((await gate(env, '', path, manager)).data.code, 'STAFF_WORK_LOGIN_REQUIRED');
    }
    const response = await worker.fetch(new Request('https://example.test/staff-profile', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body('list', manager))
    }), env);
    assert.equal((await response.json()).code, 'STAFF_WORK_LOGIN_REQUIRED');
    const logged = await call(env, 'login', { pin }, manager);
    assert.equal(logged.status, 200);
    assert.equal(logged.data.authRole, 'manager');
    assert.equal(logged.data.attendance.owner, manager.id);
    assert.equal(logged.data.attendance.record.at, now);
    assert.equal(await gate(env, logged.data.workSession, '/sync', manager), null);
    assert.equal(await gate(env, logged.data.workSession, '/staff-profile', manager), null);
    const out = await withNow(now + 3600000, () => call(env, 'logout', {
      auth: { ...body('logout', manager).auth, workSession: logged.data.workSession }
    }, manager));
    assert.equal(out.data.attendance.record.out, now + 3600000);
    assert.equal((await gate(env, logged.data.workSession, '/sync', manager)).data.code, 'STAFF_WORK_LOGIN_REQUIRED');
    const relogged = await withNow(now + 4000000, () => call(env, 'login', { pin }, manager));
    assert.equal(relogged.data.attendance.record.at, now);
    assert.equal(relogged.data.attendance.record.sessions.length, 2);
  });
});

test('manager inspection authenticates either manager PIN without exposing the teacher device bearer', async () => {
  const env = await fixture();
  const sourceAuth = { id: 'teacher-a', scope: 'own' };
  const loginInput = { app: 'task', auth: { mode: 'person', id: 'teacher-a', token: 'device-teacher-a' }, action: 'login', pin };
  const loginResponse = await handleManagerInspectionSession(env, 'task', loginInput, '*', sourceAuth, json, new Set(['manager-a']));
  assert.equal(loginResponse.status, 200);
  const logged = await loginResponse.json();
  assert.equal(logged.active, true);
  assert.match(logged.managerSession, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(logged).includes('device-teacher-a'), false);
  assert.equal(JSON.stringify(logged).includes(pin), false);
  const inspectionAuth = await resolveManagerInspectionAuth(env, 'task', {
    mode: 'manager_inspection', managerId: 'manager-a', token: logged.managerSession
  }, new Set(['manager-a']));
  assert.equal(inspectionAuth.scope, 'own');
  assert.equal(inspectionAuth.id, 'teacher-a');
  assert.equal(inspectionAuth.role, 'teacher');
  assert.equal(inspectionAuth.inspection, true);
  const logoutResponse = await handleManagerInspectionSession(env, 'task', {
    app: 'task', auth: { mode: 'manager_inspection', managerId: 'manager-a', token: logged.managerSession }, action: 'logout'
  }, '*', inspectionAuth, json, new Set(['manager-a']));
  assert.equal(logoutResponse.status, 200);
  assert.equal(await resolveManagerInspectionAuth(env, 'task', {
    mode: 'manager_inspection', managerId: 'manager-a', token: logged.managerSession
  }, new Set(['manager-a'])), null);
});

test('manager inspection does not require the manager to be enrolled in teacher attendance login', async () => {
  const env = await fixture();
  env.DB.db.prepare('UPDATE staff_private_profiles SET login_enabled=0 WHERE staff_id=?').run('manager-a');
  const sourceAuth = { id: 'teacher-a', scope: 'own' };
  const response = await handleManagerInspectionSession(env, 'task', {
    app: 'task', auth: { mode: 'person', id: 'teacher-a', token: 'device-teacher-a' }, action: 'login', pin
  }, '*', sourceAuth, json, new Set(['manager-a']));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).active, true);
});

test('five parallel bad attempts reserve only five verification slots then unlock after five minutes', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    const responses = await Promise.all(Array.from({ length: 15 }, () => call(env, 'login', { pin: '9999' })));
    assert.equal(responses.filter(r => r.data.code === 'STAFF_WORK_PIN_INCORRECT').length, 4);
    assert.equal(responses.filter(r => r.data.code === 'STAFF_WORK_PIN_LOCKED').length, 11);
    const state = env.DB.db.prepare('SELECT * FROM staff_private_profiles WHERE staff_id=?').get(teacher.id);
    assert.equal(state.failed_attempts, 5);
    assert.equal(state.attempt_revision, 5);
    assert.equal(state.locked_until, now + 300000);
    assert.equal((await call(env, 'login', { pin })).status, 429);
    assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM checks').get().n, 0);
  });
  const retry = await withNow(now + 300001, () => call(env, 'login', { pin }));
  assert.equal(retry.status, 200);
  assert.equal(env.DB.db.prepare('SELECT failed_attempts n FROM staff_private_profiles WHERE staff_id=?').get(teacher.id).n, 0);
});

test('midnight, credential reset, data generation, and cross-person tokens cannot unlock a session', async () => {
  const env = await fixture();
  const login = await withNow(now, () => call(env, 'login', { pin }));
  assert.equal(await withNow(now, () => gate(env, login.data.workSession)), null);
  const next = await withNow(Date.parse('2026-09-10T00:00:00+09:00'), () => gate(env, login.data.workSession));
  assert.equal(next.data.code, 'STAFF_WORK_LOGIN_REQUIRED');
  env.DB.db.exec('UPDATE app_data_generations SET generation=3');
  assert.equal((await withNow(now, () => gate(env, login.data.workSession))).data.code, 'STAFF_WORK_LOGIN_REQUIRED');
  env.DB.db.exec('UPDATE app_data_generations SET generation=2; UPDATE staff_private_profiles SET credential_revision=2');
  assert.equal((await withNow(now, () => gate(env, login.data.workSession))).data.code, 'STAFF_WORK_LOGIN_REQUIRED');
});

test('status on restored tab resumes active day without changing attendance; logout needs its work token', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    const login = await call(env, 'login', { pin });
    const status = await call(env, 'status', { auth: { ...body('status').auth, workSession: login.data.workSession } });
    assert.equal(status.data.active, true);
    assert.equal(status.data.attendance.record.at, now);
    const out = await call(env, 'logout');
    assert.equal(out.status, 409);
    assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM staff_work_sessions WHERE revoked=0').get().n, 1);
  });
});

test('admin private profiles expose contacts only to managers, enforce CAS and hash PIN resets', async () => {
  const env = await fixture();
  async function profile(input, auth = manager) {
    const response = await handleStaffProfile(env, 'task', input, '*', auth, json);
    return { status: response.status, data: await response.json() };
  }
  assert.equal((await profile({ action: 'list' }, teacher)).status, 403);
  const list = await profile({ action: 'list' });
  assert.equal(list.data.profiles.length, 3);
  assert.equal(list.data.profiles.find(p => p.staffId === teacher.id).phone, '010-0000-0000');
  assert.equal(JSON.stringify(list).includes('pin_hash'), false);
  const update = await profile({ action: 'update', staffId: teacher.id, phone: '010-0000-0001', expectedRevision: 1 });
  assert.equal(update.data.revision, 2);
  const stale = await profile({ action: 'update', staffId: teacher.id, phone: '', expectedRevision: 1 });
  assert.equal(stale.data.code, 'STAFF_PROFILE_CONFLICT');
  const reset = await profile({ action: 'reset_pin', staffId: teacher.id, pin: '9372', expectedRevision: 2 });
  assert.equal(reset.status, 200);
  assert.equal(reset.data.revision, 3);
  const saved = env.DB.db.prepare('SELECT * FROM staff_private_profiles WHERE staff_id=?').get(teacher.id);
  assert.equal(saved.phone, '010-0000-0001');
  assert.notEqual(saved.pin_hash, '9372');
  assert.equal(saved.pin_hash, await deriveStaffPinHash('9372', saved.pin_salt, pepper));
  assert.equal((await withNow(now, () => call(env, 'login', { pin: '9372' }))).status, 200);
  const publicRows = env.DB.db.prepare('SELECT data FROM staff').all();
  assert.equal(JSON.stringify(publicRows).includes('010-'), false);
});

test('actual deployed entry gates sync, attendance, search, curriculum and other teacher writes', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    for (const path of ['/sync', '/staff-attendance', '/search', '/curriculum', '/book-issue', '/lesson-create', '/feedback-polish', '/parent-portal']) {
      const response = await worker.fetch(new Request('https://test.invalid' + path, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body('clock_in')) }), env, {});
      assert.equal(response.status, 409, path);
      assert.equal((await response.json()).code, 'STAFF_WORK_LOGIN_REQUIRED', path);
    }
    const request = new Request('https://test.invalid/staff-work-session', { method: 'POST',
      body: JSON.stringify(body('login', teacher, { pin })) });
    const login = await worker.fetch(request, env, {});
    assert.equal(login.status, 200);
    assert.equal((await login.json()).active, true);
    const invalid = await worker.fetch(new Request('https://test.invalid/staff-work-session', { method: 'POST',
      body: JSON.stringify({ ...body('status'), auth: { ...body('status').auth, token: 'invalid' } }) }), env, {});
    assert.equal(invalid.status, 401);
  });
});

test('invalid PIN format/configuration and missing generation fail without fabricating attendance', async () => {
  const env = await fixture();
  assert.equal((await call(env, 'login', { pin: '12' })).status, 400);
  env.WB_STAFF_PIN_PEPPER = '';
  assert.equal((await call(env, 'login', { pin })).status, 503);
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM checks').get().n, 0);
  await assert.rejects(() => deriveStaffPinHash('bad', 'ab'.repeat(16), pepper), /CONFIGURATION_INVALID/);
  env.WB_STAFF_PIN_PEPPER = pepper;
  env.DB.db.exec('DELETE FROM app_data_generations');
  assert.equal((await call(env, 'login', { pin })).status, 503);
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM checks').get().n, 0);
});

test('array app normalization cannot bypass the work gate at core or wrapper endpoints', async () => {
  const env = await fixture();
  for (const path of ['/sync', '/staff-attendance', '/search', '/curriculum']) {
    const response = await worker.fetch(new Request('https://test.invalid' + path, { method: 'POST',
      body: JSON.stringify({ ...body('clock_in'), app: ['task'] }) }), env, {});
    assert.equal(response.status, 400, path);
  }
  const response = await guardStaffWorkAccess(env, { ...body(''), app: ['task'] }, teacher, '/sync', '*', json);
  assert.equal(response.status, 409);
});

test('073 migration is additive, idempotent, and mirrored in the canonical schema', () => {
  const migration = readFileSync(new URL('./migrations/073_staff_work_login.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n').trim();
  const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(schema.includes(migration));
  assert.doesNotMatch(migration, /\b(?:DELETE|DROP|UPDATE)\b/i);
  const db = new TestD1();
  db.db.exec(migration);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM tokens').get().n, 3);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM staff_work_sessions').get().n, 0);
});

test('075 migration is additive and mirrored in the canonical schema', () => {
  const migration = readFileSync(new URL('./migrations/075_manager_inspection_sessions.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n').trim();
  const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS manager_inspection_sessions/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS manager_inspection_attempts/);
  assert.match(schema, /idx_manager_inspection_sessions_device/);
  assert.doesNotMatch(migration, /\b(?:DELETE|DROP|UPDATE)\b/i);
});

// 아이디 + 4자리 PIN 로그인 (2026-12-02 대표: 지금 PIN 그대로, PIN 없는 직원만 0000 → 3일 안에 새 4자리)
const adminAuth = { scope: 'all' };
async function admin(env, action, staffId, extra = {}) {
  const list = await (await handleStaffProfile(env, 'task', { app: 'task', action: 'list' }, '*', adminAuth, json)).json();
  const row = list.profiles.find(p => p.staffId === staffId) || { revision: 0 };
  const response = await handleStaffProfile(env, 'task', { app: 'task', action, staffId, expectedRevision: row.revision, ...extra }, '*', adminAuth, json);
  return { status: response.status, data: await response.json(), row };
}
function loginDeps(env) {
  return {
    resolveAuth: async (_env, _app, auth) => ({ scope: 'own', id: auth.id }),
    previousTokenHash: async (staffId, hashes) => (hashes || []).includes('a'.repeat(64)) ? 'device-' + staffId : '',
    issueDeviceToken: async staffId => {
      const token = 'login-' + staffId + '-' + Math.random().toString(16).slice(2);
      env.DB.db.prepare('INSERT INTO tokens VALUES(?,?,?,?,0)').run('task', token, staffId, Date.now());
      return json({ ok: true, token, staffId, expiresAt: Date.now() + 1000 });
    },
    revokeDeviceToken: async token => env.DB.db.prepare('UPDATE tokens SET revoked=1 WHERE token=?').run(token),
    revokeStoredToken: async token => env.DB.db.prepare('UPDATE tokens SET revoked=1 WHERE token=?').run(token),
    trimDevices: async () => {}
  };
}
async function staffLogin(env, extra) {
  const response = await handleStaffLogin(env, 'task', { app: 'task', action: 'login', ...extra }, '*', json, loginDeps(env));
  return { status: response.status, data: await response.json() };
}

test('staff id login uses the current PIN, connects the device, and clocks in', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    const made = await admin(env, 'set_login', teacher.id);
    assert.equal(made.status, 200);
    assert.equal(made.data.loginId, 'wbteacher-a');
    assert.equal(made.data.mustChange, false);
    const result = await staffLogin(env, { loginId: ' WBteacher-a ', pin });
    assert.equal(result.status, 200);
    assert.equal(result.data.staffId, teacher.id);
    assert.match(result.data.token, /^login-teacher-a-/);
    assert.match(result.data.workSession, /^[a-f0-9]{64}$/);
    const unknown = await staffLogin(env, { loginId: 'wbnobody', pin });
    assert.equal(unknown.status, 401);
  });
});

test('staff without a PIN start at 0000 and must change it within 3 days', async () => {
  const env = await fixture();
  env.DB.db.prepare('INSERT INTO staff VALUES(?,?,?)').run('task', 'teacher-c', JSON.stringify({ id: 'teacher-c', name: '김 선생' }));
  await withNow(now, async () => {
    const made = await admin(env, 'set_login', 'teacher-c');
    assert.equal(made.data.loginId, 'wb김선생');
    assert.equal(made.data.mustChange, true);
    const first = await staffLogin(env, { loginId: 'wb김선생', pin: '0000' });
    assert.deepEqual(first.data, { ok: true, mustChange: true });
    const same = await staffLogin(env, { action: 'change_pin', loginId: 'wb김선생', pin: '0000', newPin: '0000' });
    assert.equal(same.status, 400);
    const changed = await staffLogin(env, { action: 'change_pin', loginId: 'wb김선생', pin: '0000', newPin: '1357' });
    assert.equal(changed.status, 200);
    assert.ok(changed.data.token);
    assert.equal((await staffLogin(env, { loginId: 'wb김선생', pin: '0000' })).status, 401);
  });
  env.DB.db.prepare('INSERT INTO staff VALUES(?,?,?)').run('task', 'teacher-d', JSON.stringify({ id: 'teacher-d', name: '이선생' }));
  await withNow(now, () => admin(env, 'set_login', 'teacher-d'));
  await withNow(now + 3 * 24 * 60 * 60 * 1000 + 1, async () => {
    const expired = await staffLogin(env, { loginId: 'wb이선생', pin: '0000' });
    assert.equal(expired.status, 403);
    assert.equal(expired.data.code, 'STAFF_LOGIN_INITIAL_EXPIRED');
  });
});

test('five wrong PINs lock the id login until an admin unlocks it', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    await admin(env, 'set_login', teacher.id);
    for (let i = 1; i <= 5; i++) {
      const wrong = await staffLogin(env, { loginId: 'wbteacher-a', pin: '0001' });
      assert.equal(wrong.status, 401);
      assert.equal(wrong.data.error, '아이디 또는 비밀번호가 다릅니다'); // 횟수를 알려 주지 않는다
    }
    assert.equal((await staffLogin(env, { loginId: 'wbteacher-a', pin })).status, 423);
    // 아이디 로그인 잠금은 기존 기기의 출근 PIN을 막지 않고, 연락처 저장으로 풀리지 않는다.
    assert.equal((await call(env, 'login', { pin })).status, 200);
    assert.equal((await admin(env, 'update', teacher.id, { phone: '010-1111-2222' })).status, 200);
  });
  await withNow(now + 24 * 60 * 60 * 1000, async () => {
    const still = await staffLogin(env, { loginId: 'wbteacher-a', pin });
    assert.equal(still.status, 423);
    const list = await (await handleStaffProfile(env, 'task', { app: 'task', action: 'list' }, '*', adminAuth, json)).json();
    assert.equal(list.profiles.find(p => p.staffId === teacher.id).locked, true);
    assert.equal((await admin(env, 'unlock', teacher.id)).status, 200);
    assert.equal((await staffLogin(env, { loginId: 'wbteacher-a', pin })).status, 200);
  });
});

test('login ids are unique and only admins manage them', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    assert.equal((await admin(env, 'set_login', teacher.id, { loginId: 'wb같은이름' })).status, 200);
    const dup = await admin(env, 'set_login', 'teacher-b', { loginId: 'WB같은이름' });
    assert.equal(dup.data.code, 'STAFF_PROFILE_LOGIN_TAKEN');
    // 관리 담당자는 4자리 직원 아이디로 관리 권한을 받지 않는다.
    assert.equal((await admin(env, 'set_login', 'manager-a')).data.code, 'STAFF_PROFILE_MANAGER_LOGIN');
    env.DB.db.prepare("INSERT INTO staff_login_ids(app,staff_id,login_id,updated_at) VALUES('task','manager-a','wbmanager',1)").run();
    assert.equal((await staffLogin(env, { loginId: 'wbmanager', pin })).status, 401);
    const denied = await handleStaffProfile(env, 'task', { app: 'task', action: 'set_login', staffId: teacher.id, expectedRevision: 1 }, '*', teacher, json);
    assert.equal(denied.status, 403);
  });
});

test('096 migration is additive and mirrored in the canonical schema', () => {
  const migration = readFileSync(new URL('./migrations/096_staff_login_id.sql', import.meta.url), 'utf8');
  assert.ok(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').includes(migration));
  assert.doesNotMatch(migration, /\b(?:DELETE|DROP|UPDATE|ALTER)\b/i);
});

test('a login whose clock-in fails undoes the new device connection', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    await admin(env, 'set_login', teacher.id);
    env.DB.db.exec("DELETE FROM app_data_generations"); // 출근 세션을 만들 수 없는 상태
    const result = await staffLogin(env, { loginId: 'wbteacher-a', pin });
    assert.equal(result.data.ok, false);
    const live = env.DB.db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE staff_id='teacher-a' AND token LIKE 'login-%' AND revoked=0").get();
    assert.equal(live.n, 0);
  });
});

test('the fifth try with the right PIN logs in, and an old 0000 PIN still has to be changed', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    await admin(env, 'set_login', teacher.id);
    for (let i = 1; i <= 4; i++) await staffLogin(env, { loginId: 'wbteacher-a', pin: '0001' });
    assert.equal((await staffLogin(env, { loginId: 'wbteacher-a', pin })).status, 200);
    assert.equal((await staffLogin(env, { loginId: 'wbteacher-a', pin: '0001' })).status, 401); // 잠겨 있지 않다
    // 아이디 없이 0000으로 재설정하면 막고, 이미 PIN이 0000인 직원은 아이디를 만들 때 처음 비밀번호로 본다.
    assert.equal((await admin(env, 'reset_pin', 'manager-a', { pin: '0000' })).data.code, 'STAFF_PROFILE_LOGIN_REQUIRED');
    env.DB.db.prepare('INSERT INTO staff VALUES(?,?,?)').run('task', 'teacher-e', JSON.stringify({ id: 'teacher-e', name: '오선생' }));
    const salt = 'cd'.repeat(16);
    env.DB.db.prepare('INSERT INTO staff_private_profiles(app,staff_id,phone,login_enabled,pin_salt,pin_hash,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run('task', 'teacher-e', '', 1, salt, await deriveStaffPinHash('0000', salt, pepper), now);
    assert.equal((await admin(env, 'set_login', 'teacher-e')).data.mustChange, true);
  });
});

test('a failed re-login keeps the device that was already connected', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    await admin(env, 'set_login', teacher.id);
    env.DB.db.exec("DELETE FROM app_data_generations");
    const result = await staffLogin(env, { loginId: 'wbteacher-a', pin, previousTokenHashes: ['a'.repeat(64)] });
    assert.equal(result.data.ok, false);
    assert.equal(env.DB.db.prepare("SELECT revoked FROM tokens WHERE token='device-teacher-a'").get().revoked, 0);
    env.DB.db.exec("INSERT INTO app_data_generations VALUES('task',2)");
    assert.equal((await staffLogin(env, { loginId: 'wbteacher-a', pin, previousTokenHashes: ['a'.repeat(64)] })).status, 200);
    assert.equal(env.DB.db.prepare("SELECT revoked FROM tokens WHERE token='device-teacher-a'").get().revoked, 1);
  });
});

test('an id write never lands when the PIN write in the same batch lost a race', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    await admin(env, 'set_login', teacher.id, { loginId: 'wbfirst' });
    const original = env.DB.batch.bind(env.DB);
    env.DB.batch = statements => { // 읽은 뒤 쓰기 전에 다른 화면이 먼저 저장한 상황
      env.DB.db.prepare("UPDATE staff_private_profiles SET credential_revision=credential_revision+1 WHERE staff_id='teacher-a'").run();
      return original(statements);
    };
    const lost = await admin(env, 'set_login', teacher.id, { loginId: 'wbsecond' });
    assert.equal(lost.data.code, 'STAFF_PROFILE_CONFLICT');
    assert.equal(env.DB.db.prepare("SELECT login_id FROM staff_login_ids WHERE staff_id='teacher-a'").get().login_id, 'wbfirst');
  });
});

test('a new device token is cleaned up when something fails after it was issued', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    await admin(env, 'set_login', teacher.id);
    const deps = loginDeps(env);
    deps.resolveAuth = async () => { throw new Error('boom'); };
    const response = await handleStaffLogin(env, 'task', { app: 'task', action: 'login', loginId: 'wbteacher-a', pin }, '*', json, deps);
    assert.equal(response.status, 503);
    const live = env.DB.db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE staff_id='teacher-a' AND token LIKE 'login-%' AND revoked=0").get();
    assert.equal(live.n, 0);
  });
});

test('a login with three devices connected keeps the newest three only after it succeeds', async () => {
  const env = await fixture();
  await withNow(now, async () => {
    await admin(env, 'set_login', teacher.id);
    const insert = env.DB.db.prepare('INSERT INTO tokens VALUES(?,?,?,?,0)');
    insert.run('task', 'old-pad', teacher.id, now - 2000); insert.run('task', 'old-phone', teacher.id, now - 1000);
    insert.run('task', 'other-teacher', 'teacher-b', 1);
    const live = id => env.DB.db.prepare('SELECT token FROM tokens WHERE staff_id=? AND revoked=0').all(id).map(r => r.token);
    const deps = loginDeps(env);
    deps.trimDevices = (id, keep) => trimDevices(env, 'task', id, keep);
    // 출근이 실패하면 새 연결만 지우고 기존 세 기기는 그대로 둔다.
    env.DB.db.exec("DELETE FROM app_data_generations");
    const failed = await handleStaffLogin(env, 'task', { app: 'task', action: 'login', loginId: 'wbteacher-a', pin }, '*', json, deps);
    assert.equal((await failed.json()).ok, false);
    assert.deepEqual(live(teacher.id).sort(), ['device-teacher-a', 'old-pad', 'old-phone']);
    env.DB.db.exec("INSERT INTO app_data_generations VALUES('task',2)");
    const response = await handleStaffLogin(env, 'task', { app: 'task', action: 'login', loginId: 'wbteacher-a', pin }, '*', json, deps);
    assert.equal(response.status, 200);
    const { token } = await response.json();
    const left = live(teacher.id);
    assert.equal(left.length, 3);
    assert.ok(left.includes(token) && !left.includes('old-pad') && left.includes('old-phone') && left.includes('device-teacher-a'));
    assert.ok(live('teacher-b').includes('other-teacher'));
  });
});

test('actual worker id login with three devices connected trims to the newest three', async () => {
  const env = await fixture();
  env.DB.db.exec(`CREATE TABLE bootstrap_codes (app TEXT NOT NULL, code_hash TEXT NOT NULL, staff_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (app, code_hash))`);
  await withNow(now, async () => {
    await admin(env, 'set_login', teacher.id);
    const insert = env.DB.db.prepare('INSERT INTO tokens VALUES(?,?,?,?,0)');
    insert.run('task', 'sha256:' + 'a'.repeat(64), teacher.id, now - 2000); insert.run('task', 'sha256:' + 'b'.repeat(64), teacher.id, now - 1000);
    const live = () => env.DB.db.prepare("SELECT token FROM tokens WHERE app='task' AND staff_id='teacher-a' AND revoked=0").all().map(r => r.token);
    assert.equal(live().length, 3);
    const response = await worker.fetch(new Request('https://test.invalid/staff-login', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app: 'task', action: 'login', loginId: 'wbteacher-a', pin }) }), env, {});
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    const left = live();
    assert.equal(left.length, 3);
    assert.ok(!left.includes('sha256:' + 'a'.repeat(64)) && left.includes('sha256:' + 'b'.repeat(64)) && left.includes('device-teacher-a'));
  });
});
