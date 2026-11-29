/* 하루브레인 맥 로컬 모드 — 학생 기록까지 이 서버가 정본일 때(dataDir). 워커·외부 망 없이 합성 자료만 쓴다. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStaffServer } from './haru-staff-server.mjs';

const dir = await mkdtemp(path.join(os.tmpdir(), 'haru-local-'));
const config = { privateDir: path.join(dir, 'private'), dataDir: path.join(dir, 'data'), port: 0, publicOrigin: 'https://haru.example.test',
  fetch: async () => { throw new Error('로컬 모드는 바깥으로 요청하지 않는다'); } };
const app = await createStaffServer(config);
await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
config.port = app.server.address().port;
const origin = 'http://127.0.0.1:' + config.port;
async function request(p, method = 'GET', data, token) {
  const r = await fetch(origin + p, { method, redirect: 'manual', headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) }, ...(data ? { body: JSON.stringify(data) } : {}) });
  return { status: r.status, headers: r.headers, body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text() };
}
try {
  // 선생님 계정 → 첫 로그인 암호 변경 → 관리 세션
  app.seed('wb가상교사', '가상 교사', '0000');
  const first = await request('/api/haru/staff/login', 'POST', { id: 'wb가상교사', password: '0000' });
  await request('/api/haru/staff/password', 'POST', { currentPassword: '0000', password: '가상비밀번호1234' }, first.body.token);
  const staff = (await request('/api/haru/staff/login', 'POST', { id: 'wb가상교사', password: '가상비밀번호1234' })).body.token;

  // 학생 등록은 기존 하루 관리 API(enroll) 그대로 — 이제 로컬 저장소에 들어간다
  const enrolled = await request('/api/haru/admin/enroll', 'POST', { code: 'TEST01', name: '가상 학생', cohort: '2027-pilot', consent: { at: '2026-11-29', via: 'paper' } }, staff);
  assert.equal(enrolled.status, 200);
  assert.equal((await app.kv.get('student:TEST01', 'json')).name, '가상 학생');
  assert.equal((await request('/api/haru/admin/students', 'GET', null, staff)).body.students.length, 1);

  // 다른 앱 학생(apps 에 haru 없음)은 이 서버에서 연동을 시작하지도 못한다
  await app.kv.put('student:OTHER1', JSON.stringify({ code: 'OTHER1', name: '다른 앱', apps: ['letter'] }));
  assert.equal((await request('/api/login', 'POST', { code: 'OTHER1' })).status, 401);
  assert.equal((await request('/api/login', 'POST', { code: '없는코드' })).status, 401);

  // 코드 입력 → 승인 대기 → 선생님 승인 → 토큰
  const login = await request('/api/login', 'POST', { code: 'TEST01', device: 'test' });
  assert.equal(login.body.pending, true);
  assert.equal((await request('/api/login/status?n=' + login.body.nonce)).body.pending, true);
  assert.equal((await request('/api/haru/today', 'GET', null, 'f'.repeat(32))).status, 401);
  const pending = await request('/api/haru/staff/pending', 'GET', null, staff);
  assert.deepEqual(pending.body.pending.map(r => r.code), ['TEST01']);
  assert.equal((await request('/api/haru/staff/pending')).status, 401);   // 로그인 없이 승인 줄을 볼 수 없다
  assert.equal((await request('/api/haru/staff/approve', 'POST', { nonce: login.body.nonce, approve: true }, staff)).body.state, 'approved');
  const done = await request('/api/login/status?n=' + login.body.nonce);
  const tok = done.body.token;
  assert.match(tok, /^[a-f0-9]{32}$/);
  assert.equal(done.body.student.code, 'TEST01');
  assert.equal(done.body.student.consent, undefined);   // 보호자 동의 기록은 학생 기기로 나가지 않는다
  assert.equal((await request('/api/login/status?n=' + login.body.nonce)).status, 404);   // 한 번만

  // 학생 경로는 로컬 저장소를 쓴다
  const today = await request('/api/haru/today', 'GET', null, tok);
  assert.equal(today.status, 409);   // 플랜 없음 — 하루 처리 모듈까지 닿았다는 뜻
  const put = await request('/api/haru/state', 'PUT', { state: { days: {} } }, tok);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal((await request('/api/haru/admin/students', 'GET', null, tok)).status, 401);   // 학생 토큰으로 관리 경로는 안 열린다
  const refreshed = await request('/api/token/refresh', 'POST', {}, tok);
  assert.match(refreshed.body.token, /^[a-f0-9]{32}$/);

  // 거절
  const l2 = await request('/api/login', 'POST', { code: 'TEST01' });
  await request('/api/haru/staff/approve', 'POST', { nonce: l2.body.nonce, approve: false }, staff);
  assert.equal((await request('/api/login/status?n=' + l2.body.nonce)).body.denied, true);

  // 학생 화면은 이 서버가 직접 낸다(옛 워커로 보내지 않는다), 색인 막기 헤더
  const page = await request('/haru/');
  assert.equal(page.status, 200);
  assert.match(page.body, /api\/login/);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal((await request('/haru/parent.html')).status, 200);
  const sw = await request('/haru/sw.js');
  assert.match(sw.body, /const VERSION = 'wbh-shell-[a-f0-9]{10}'/);
  assert.equal((await request('/haru/AGENTS.md')).status, 404);
  assert.equal((await request('/haru/../reading-server/server.mjs')).status, 404);
  assert.equal((await request('/haru/calc.test.cjs')).status, 404);
  console.log('haru-local: ok');
} finally {
  await new Promise(resolve => app.server.close(resolve));
  app.db.close();
  await rm(dir, { recursive: true, force: true });
}
