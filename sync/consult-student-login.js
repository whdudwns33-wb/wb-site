// 컨설팅 학생 아이디·비밀번호 로그인 (2026-12-02 대표 결정: 처음 0000·3일, 첫 로그인에서 바꾸기).
import { hashPassword } from './task-director.js';

const INITIAL_PASSWORD = '0000';
const INITIAL_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const LOCK_MS = 5 * 60 * 1000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const LOGIN_ID_RE = /^[^\s\u0000-\u001f]{2,40}$/u;
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const randomSalt = () => hex(crypto.getRandomValues(new Uint8Array(16)));
const loginIdOf = value => String(value || '').trim().normalize('NFC').toLowerCase();
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let delta = 0;
  for (let i = 0; i < a.length; i++) delta |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return delta === 0;
}
const fail = (json, origin, code, error, status) => json({ ok: false, code, error }, status, origin);

/** 학생 로그인. deps.activeStudent(id), deps.issueDeviceToken(id, 같은 기기 토큰 해시 목록) → /exchange 응답. */
export async function handleStudentLogin(env, app, body, origin, json, deps) {
  if (app !== 'consult') return fail(json, origin, 'STUDENT_LOGIN_APP', '컨설팅 플래너에서만 사용할 수 있습니다', 400);
  if (!['login', 'change_password'].includes(body.action)) return fail(json, origin, 'STUDENT_LOGIN_ACTION', '요청 종류를 확인해 주세요', 400);
  const loginId = loginIdOf(body.loginId), password = String(body.password || '');
  const generic = () => fail(json, origin, 'LOGIN_FAILED', '아이디 또는 비밀번호가 맞지 않습니다', 401);
  if (!loginId || loginId.length > 64 || !password || password.length > 128) return generic();
  const row = await env.DB.prepare('SELECT * FROM consult_student_logins WHERE login_id=? LIMIT 1').bind(loginId).first();
  if (!row || !await deps.activeStudent(row.student_id)) { await hashPassword(password, 'unknown-student'); return generic(); }
  const now = Date.now();
  // 검증 전에 시도권을 원자적으로 예약해 동시 요청도 5번을 넘지 못하게 한다.
  const attempt = await env.DB.prepare('UPDATE consult_student_logins SET ' +
    'failures=CASE WHEN locked_until>0 AND locked_until<=? THEN 1 ELSE failures+1 END,' +
    'locked_until=CASE WHEN locked_until>0 AND locked_until<=? THEN 0 WHEN failures+1>=5 THEN ? ELSE 0 END,' +
    'attempt_revision=attempt_revision+1 WHERE student_id=? AND revision=? AND locked_until<=? AND (failures<5 OR locked_until>0) ' +
    'RETURNING attempt_revision').bind(now, now, now + LOCK_MS, row.student_id, row.revision, now).first();
  if (!attempt) return fail(json, origin, 'LOGIN_LOCKED', '시도 횟수가 많습니다. 5분 후 다시 시도해 주세요', 429);
  if (!safeEqual(await hashPassword(password, row.salt), row.password_hash)) return generic();
  await env.DB.prepare('UPDATE consult_student_logins SET failures=0,locked_until=0 WHERE student_id=? AND attempt_revision=?')
    .bind(row.student_id, attempt.attempt_revision).run();
  // 화면이 보낸 '미전송 기록 주인'과 다른 학생이면 기기 연결·비밀번호 변경 전에 멈춘다.
  if (body.expectStudentId !== undefined && String(body.expectStudentId) !== String(row.student_id)) {
    return fail(json, origin, 'UNSENT_OTHER_ACCOUNT', '이 기기에 다른 계정의 보내지 않은 기록이 있습니다. 원래 화면에서 동기화한 뒤 다시 로그인해 주세요', 409);
  }
  if (Number(row.must_change)) {
    if (now > Number(row.initial_expires_at)) return fail(json, origin, 'INITIAL_EXPIRED', '처음 비밀번호 0000은 3일이 지나 막혔습니다. 원장님께 다시 설정을 요청해 주세요', 403);
    if (body.action === 'login') return json({ ok: true, mustChange: true }, 200, origin);
    const next = String(body.newPassword || '');
    if (next.length < 8 || next.length > 128 || next === password) return fail(json, origin, 'NEW_PASSWORD_INVALID', '지금과 다른 새 비밀번호를 8자 이상으로 정해 주세요', 400);
    const salt = randomSalt();
    const changed = await env.DB.prepare('UPDATE consult_student_logins SET salt=?,password_hash=?,must_change=0,initial_expires_at=0,revision=revision+1,updated_at=? WHERE student_id=? AND revision=?')
      .bind(salt, await hashPassword(next, salt), now, row.student_id, row.revision).run();
    if (!Number(changed.meta && changed.meta.changes)) return fail(json, origin, 'LOGIN_RETRY', '계정이 변경되었습니다. 다시 로그인해 주세요', 409);
  } else if (body.action === 'change_password') return fail(json, origin, 'STUDENT_LOGIN_ACTION', '이미 비밀번호를 바꾼 계정입니다', 400);
  // 검증한 비밀번호 버전이 그대로일 때만 교환 트랜잭션이 연결·기기 정리를 한다(재설정과 겹치면 아무것도 안 바뀜).
  // 같은 기기의 기존 연결은 아래 확인이 모두 끝난 뒤에 끊는다.
  const expectedRevision = Number(row.revision) + (Number(row.must_change) ? 1 : 0);
  const changedSinceCheck = async () => {
    const latest = await env.DB.prepare('SELECT revision FROM consult_student_logins WHERE student_id=? LIMIT 1').bind(row.student_id).first();
    return !latest || Number(latest.revision) !== expectedRevision;
  };
  const previousHash = await deps.previousTokenHash(row.student_id, body.previousTokenHashes);
  const exchanged = await deps.issueDeviceToken(row.student_id, previousHash, { keepPrevious: true, studentRevision: expectedRevision });
  if (!exchanged.ok) {
    if (await changedSinceCheck()) return fail(json, origin, 'LOGIN_RETRY', '계정이 변경되었습니다. 다시 로그인해 주세요', 409);
    return exchanged;
  }
  const device = await exchanged.json();
  // 교환이 검증한 버전으로 커밋됐으면 로그인은 성공이다. 그 뒤의 재설정은 로그인 뒤 재설정과 같다(기기 연결은 유지하는 규칙).
  try {
    if (previousHash) await deps.revokeStoredToken(previousHash);
  } catch (error) {
    try { await deps.revokeDeviceToken(device.token); } catch (_) { /* 원래 오류(500)를 그대로 알린다 */ }
    throw error;
  }
  return json({ ok: true, authRole: 'student', staffId: row.student_id, token: device.token, expiresAt: device.expiresAt, loginId: row.login_id }, 200, origin);
}

/** 원장만: 학생 로그인 아이디 목록 · 만들기/바꾸기 · 0000으로 다시 설정 · 잠금 풀기. */
export async function handleStudentAccount(env, app, body, origin, json, auth, deps) {
  if (app !== 'consult' || !auth || auth.scope !== 'all') return fail(json, origin, 'DIRECTOR_REQUIRED', '원장만 학생 로그인을 관리할 수 있습니다', 403);
  const now = Date.now();
  if (body.action === 'list') {
    const rows = (await env.DB.prepare('SELECT student_id,login_id,must_change,initial_expires_at,locked_until FROM consult_student_logins').all()).results || [];
    return json({ ok: true, accounts: rows.map(r => ({ studentId: r.student_id, loginId: r.login_id, mustChange: Number(r.must_change) === 1,
      initialExpiresAt: Number(r.initial_expires_at), locked: Number(r.locked_until) > now })) }, 200, origin);
  }
  const studentId = String(body.studentId || '');
  if (!SAFE_ID.test(studentId) || !await deps.activeStudent(studentId)) return fail(json, origin, 'STUDENT_NOT_FOUND', '학생을 다시 선택해 주세요', 404);
  const existing = await env.DB.prepare('SELECT * FROM consult_student_logins WHERE student_id=? LIMIT 1').bind(studentId).first();
  if (body.action === 'set') {
    const loginId = loginIdOf(body.loginId);
    if (!LOGIN_ID_RE.test(loginId)) return fail(json, origin, 'LOGIN_ID_INVALID', '아이디는 띄어쓰기 없이 2~40자로 정해 주세요', 400);
    const taken = await env.DB.prepare('SELECT student_id AS id FROM consult_student_logins WHERE login_id=? AND student_id<>? ' +
      'UNION SELECT login_id FROM admin_accounts WHERE login_id=? UNION SELECT login_id FROM consult_manager_accounts WHERE login_id=? LIMIT 1')
      .bind(loginId, studentId, loginId, loginId).first();
    if (taken) return fail(json, origin, 'LOGIN_ID_TAKEN', '이미 쓰는 아이디입니다. 다른 아이디를 정해 주세요', 409);
    if (existing) {
      await env.DB.prepare('UPDATE consult_student_logins SET login_id=?,updated_at=? WHERE student_id=?').bind(loginId, now, studentId).run();
      return json({ ok: true, studentId, loginId }, 200, origin);
    }
    const salt = randomSalt();
    await env.DB.prepare('INSERT INTO consult_student_logins(student_id,login_id,salt,password_hash,must_change,initial_expires_at,updated_at) VALUES(?,?,?,?,1,?,?)')
      .bind(studentId, loginId, salt, await hashPassword(INITIAL_PASSWORD, salt), now + INITIAL_TTL_MS, now).run();
    return json({ ok: true, studentId, loginId, mustChange: true }, 200, origin);
  }
  if (!existing) return fail(json, origin, 'LOGIN_NOT_FOUND', '먼저 아이디를 만들어 주세요', 404);
  if (body.action === 'reset') {
    const salt = randomSalt();
    await env.DB.prepare('UPDATE consult_student_logins SET salt=?,password_hash=?,must_change=1,initial_expires_at=?,revision=revision+1,failures=0,locked_until=0,updated_at=? WHERE student_id=?')
      .bind(salt, await hashPassword(INITIAL_PASSWORD, salt), now + INITIAL_TTL_MS, now, studentId).run();
    return json({ ok: true, studentId, mustChange: true }, 200, origin);
  }
  if (body.action === 'unlock') {
    await env.DB.prepare('UPDATE consult_student_logins SET failures=0,locked_until=0,updated_at=? WHERE student_id=?').bind(now, studentId).run();
    return json({ ok: true, studentId }, 200, origin);
  }
  return fail(json, origin, 'STUDENT_ACCOUNT_ACTION', '요청 종류를 확인해 주세요', 400);
}
