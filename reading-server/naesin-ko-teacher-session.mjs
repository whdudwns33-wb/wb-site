import { readJsonBody } from './request-body.mjs';

export const PAPER_TEACHER_SESSION_PATH = '/api/naesin-ko/paper-staff-session';
const COOKIE_NAME = '__Host-wb-ko-teacher';
const COOKIE_FLAGS = '; Path=/; Secure; HttpOnly; SameSite=Strict';
const TTL_SECONDS = 8 * 60 * 60;
const WINDOW_MS = 10 * 60 * 1000;
const encoder = new TextEncoder();
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
const digest = async value => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
const reply = (status, body, cookie) => new Response(JSON.stringify(body), { status, headers: {
  'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  ...(cookie ? { 'Set-Cookie': cookie } : {}),
} });

function cookieToken(request) {
  const entries = (request.headers.get('Cookie') || '').split(';').map(part => part.trim());
  const value = entries.find(entry => entry.startsWith(COOKIE_NAME + '='))?.slice(COOKIE_NAME.length + 1);
  return /^[a-f0-9]{64}$/.test(value || '') ? value : null;
}

export async function resolvePaperTeacher(request, taskAuth, sessions) {
  const token = cookieToken(request);
  if (!token || !taskAuth || !sessions) return null;
  const { identity } = await sessions('staffSessionGet', { key: await digest(token), now: Date.now() });
  if (!identity || !await taskAuth.isCurrent(identity)) return null;
  return identity;
}

export function isPaperTeacherOrigin(request) {
  return request.headers.get('Origin') === new URL(request.url).origin;
}

export async function handlePaperTeacherSession(request, taskAuth, sessions) {
  if (request.method === 'GET') {
    const identity = await resolvePaperTeacher(request, taskAuth, sessions);
    return reply(200, { enabled: Boolean(taskAuth && sessions), name: identity?.name || '' });
  }
  if (request.method !== 'POST') return reply(405, { error: '요청 방식을 확인해 주세요.' });
  if (!isPaperTeacherOrigin(request)) return reply(403, { error: '요청 출처를 확인해 주세요.' });
  if (!taskAuth || !sessions) return reply(503, { error: '업무지시서 계정 연결이 준비 중입니다.' });
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) return reply(415, { error: '요청 형식을 확인해 주세요.' });
  const body = await readJsonBody(request, 2048);
  const previous = cookieToken(request);
  if (body?.action === 'logout') {
    if (previous) await sessions('staffSessionDelete', { key: await digest(previous) });
    return reply(200, { ok: true }, `${COOKIE_NAME}=${COOKIE_FLAGS}; Max-Age=0`);
  }
  if (typeof body?.id !== 'string' || !body.id.trim() || body.id.length > 64 || typeof body.password !== 'string' || !body.password || body.password.length > 128) {
    return reply(400, { error: '업무지시서 아이디와 비밀번호를 확인해 주세요.' });
  }
  const now = Date.now();
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const slot = await sessions('staffLoginAttempt', { key: await digest(ip), now });
  if (!slot.allowed) return reply(429, { error: '로그인 시도가 많습니다. 잠시 후 다시 시도해 주세요.' });
  const identity = await taskAuth.verify(body.id, body.password);
  if (identity.status === 403) return reply(403, { error: '업무지시서에서 먼저 초기 비밀번호를 변경해 주세요.' });
  if (identity.status === 423 || identity.status === 429) return reply(429, { error: '로그인이 잠겼습니다. 업무지시서에서 확인해 주세요.' });
  if (identity.status === 503) return reply(503, { error: '업무지시서 계정에 연결할 수 없습니다. 잠시 후 시도해 주세요.' });
  if (identity.status !== 200) return reply(401, { error: '아이디, 비밀번호 또는 시험지 관리 권한을 확인해 주세요.' });
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await sessions('staffSessionPut', { key: await digest(token), expires: now + TTL_SECONDS * 1000, now,
    identity: { staffId: identity.staffId, revision: identity.revision, kind: identity.kind, name: identity.name } });
  if (previous) await sessions('staffSessionDelete', { key: await digest(previous) });
  return reply(200, { ok: true }, `${COOKIE_NAME}=${token}${COOKIE_FLAGS}; Max-Age=${TTL_SECONDS}`);
}

export function createPaperTeacherSessions(sql) {
  sql('CREATE TABLE IF NOT EXISTS staff_sessions (key TEXT PRIMARY KEY, identity TEXT NOT NULL, expires INTEGER NOT NULL)');
  sql('CREATE TABLE IF NOT EXISTS staff_login_attempts (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires INTEGER NOT NULL)');
  return (action, { key, now, expires, identity } = {}) => {
    switch (action) {
      case 'staffSessionGet': {
        const [row] = sql('SELECT identity FROM staff_sessions WHERE key=? AND expires>?', key, now);
        return { identity: row ? JSON.parse(row.identity) : null };
      }
      case 'staffSessionPut':
        sql('DELETE FROM staff_sessions WHERE expires<=?', now);
        sql('INSERT INTO staff_sessions(key,identity,expires) VALUES(?,?,?)', key, JSON.stringify(identity), expires);
        return { ok: true };
      case 'staffSessionDelete':
        sql('DELETE FROM staff_sessions WHERE key=?', key);
        return { ok: true };
      case 'staffLoginAttempt': {
        sql('DELETE FROM staff_login_attempts WHERE expires<=?', now);
        const [row] = sql('INSERT INTO staff_login_attempts(key,attempts,expires) VALUES(?,1,?) ' +
          'ON CONFLICT(key) DO UPDATE SET attempts=attempts+1 WHERE attempts<15 RETURNING attempts', key, now + WINDOW_MS);
        return { allowed: Boolean(row) };
      }
      default: return null;
    }
  };
}
