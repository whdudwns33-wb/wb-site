/* 하루브레인 맥 로컬 모드 — 학생 기록까지 이 서버가 정본일 때(dataDir). 워커·외부 망 없이 합성 자료만 쓴다. */
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStaffServer, HARU_FILES } from './haru-staff-server.mjs';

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
  // 직원용 설치 정보(하루원내 · /sw.js)는 학생·보호자 화면에 붙지 않고, 직원 화면에는 붙는다
  assert.ok(!page.body.includes('하루원내'));
  assert.ok(!(await request('/haru/parent.html')).body.includes('하루원내'));
  assert.ok((await request('/haru/staff/')).body.includes('하루원내'));
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal((await request('/haru/parent.html')).status, 200);
  const sw = await request('/haru/sw.js');
  assert.match(sw.body, /const VERSION = 'wbh-shell-[a-f0-9]{10}'/);
  assert.equal((await request('/haru/AGENTS.md')).status, 404);
  assert.equal((await request('/haru/../reading-server/server.mjs')).status, 404);
  assert.equal((await request('/haru/calc.test.cjs')).status, 404);

  // ── 독립 검수(Codex, PR #583) 발견 고친 것 ──
  // 1·9: 공개 파일은 워커 배포 목록과 같은 것만, JSON 은 원본 바이트 그대로
  const dist = await readFile(new URL('./build-dist.mjs', import.meta.url), 'utf8');
  assert.deepEqual(HARU_FILES, JSON.parse(dist.match(/const HARU_FILES = (\[[^\]]+\])/)[1].replace(/'/g, '"')));
  for (const hidden of ['/haru/gen.js', '/haru/pack-sample.json', '/haru/facts.json', '/haru/kor-master-data.json', '/haru/plan-build.mjs', '/haru/README.md'])
    assert.equal((await request(hidden)).status, 404, hidden);
  assert.deepEqual((await request('/haru/atoms.json')).body, JSON.parse(await readFile(new URL('../haru/atoms.json', import.meta.url), 'utf8')));
  // 4: apps 가 없는(=워커에선 재원생 전체 허용) 명부 행은 이 서버에선 열리지 않는다
  await app.kv.put('student:NULL01', JSON.stringify({ code: 'NULL01', name: '옛 재원생', apps: null }));
  assert.equal((await request('/api/login', 'POST', { code: 'NULL01' })).status, 401);
  // 승인 뒤 토큰 받기 전에 권한이 빠지면 토큰을 내주지 않는다
  const l3 = await request('/api/login', 'POST', { code: 'TEST01' });
  await request('/api/haru/staff/approve', 'POST', { nonce: l3.body.nonce, approve: true }, staff);
  const t01 = await app.kv.get('student:TEST01', 'json');
  await app.kv.put('student:TEST01', JSON.stringify({ ...t01, apps: ['letter'] }));
  assert.equal((await request('/api/login/status?n=' + l3.body.nonce)).status, 404);
  assert.equal((await request('/api/haru/state', 'GET', null, tok)).status, 403);
  await app.kv.put('student:TEST01', JSON.stringify(t01));
  // 8: 승인한 요청은 30분 동안 받아 갈 수 있다(거절은 5분)
  const l4 = await request('/api/login', 'POST', { code: 'TEST01' });
  await request('/api/haru/staff/approve', 'POST', { nonce: l4.body.nonce, approve: true }, staff);
  const exp = app.kv.db.prepare('SELECT exp FROM kv WHERE k=?').get('pend:' + l4.body.nonce).exp;
  assert.ok(exp - Date.now() > 25 * 60000);
  // 5: API 키로는 승인 줄을 보거나 승인할 수 없다(웹 로그인만)
  app.seed('whdudwns33', '대표', '0000');
  const of = (await request('/api/haru/staff/login', 'POST', { id: 'whdudwns33', password: '0000' })).body.token;
  await request('/api/haru/staff/password', 'POST', { currentPassword: '0000', password: '대표시험비밀번호' }, of);
  const ownerTok = (await request('/api/haru/staff/login', 'POST', { id: 'whdudwns33', password: '대표시험비밀번호' })).body.token;
  const apiKey = (await request('/api/haru/staff/keys', 'POST', { user_id: 'wb가상교사', label: '시험 키' }, ownerTok)).body.token;
  assert.match(apiKey, /^hrs_/);
  assert.equal((await request('/api/haru/staff/pending', 'GET', null, apiKey)).status, 403);
  assert.equal((await request('/api/haru/staff/approve', 'POST', { nonce: l4.body.nonce, approve: false }, apiKey)).status, 403);
  // 2: 처음 암호로 받은 세션은 15분, 기한이 지나면 그 세션으로도 바꾸지 못한다
  app.seed('wb기한', '가상 교사', '0000');
  const tempLogin = await request('/api/haru/staff/login', 'POST', { id: 'wb기한', password: '0000' });
  assert.ok(tempLogin.body.expires - Date.now() <= 15 * 60000 + 1000);
  app.db.prepare('UPDATE users SET temp_until=? WHERE id=?').run(Date.now() - 1, 'wb기한');
  assert.equal((await request('/api/haru/staff/password', 'POST', { currentPassword: '0000', password: '기한뒤비밀번호1' }, tempLogin.body.token)).status, 403);
  assert.throws(() => app.seed('wb빈암호', '가상', ''));
  // 3: 처음 암호 다시 내기 — 기한 지난 계정이 다시 열리고, 없는 계정은 'missing'
  assert.equal(app.seed('wb기한', '가상 교사', '0000'), 'kept');
  assert.equal(app.reset('wb기한', '가상 교사', '0000'), 'reset');
  assert.equal((await request('/api/haru/staff/login', 'POST', { id: 'wb기한', password: '0000' })).body.mustChange, true);
  assert.equal(app.reset('wb없는사람', '가상', '0000'), 'missing');
  // 6: 로컬 모드 관리 화면은 승인 자리를 /haru/staff/ 로 안내한다
  const adminPage = await request('/admin/haru-admin.html');
  assert.ok(adminPage.body.includes('개인 계정 화면(/haru/staff/)의 [학생 연동 승인]'));
  assert.ok(!adminPage.body.includes('진로독서 관리 화면(/admin/)에서 승인하세요'));
  // 7: 서비스 워커의 오프라인 대체는 학생 홈 탐색에만
  assert.match((await request('/haru/sw.js')).body, /url\.pathname !== '\/haru\/' && url\.pathname !== '\/haru\/index\.html'\) return;/);
  // ── 재검수(REVIEW-codex-pr583-2) 새 발견 ──
  // 새 2: 첫 세션의 만료는 계정 기한을 1ms 도 넘지 않는다
  app.reset('wb기한', '가상 교사', '0000');
  const soon = Date.now() + 60000;
  app.db.prepare('UPDATE users SET temp_until=? WHERE id=?').run(soon, 'wb기한');
  assert.ok((await request('/api/haru/staff/login', 'POST', { id: 'wb기한', password: '0000' })).body.expires <= soon);
  // 새 3: 로그인이 받지 못하는 256바이트 넘는 암호로는 다시 내지 않는다(세션·키를 끊기 전에 막는다)
  assert.throws(() => app.reset('wb기한', '가상 교사', '가'.repeat(86)));
  // 3차: 저장하는 UPDATE 자체가 기한·버전을 조건으로 본다 — 해시 계산 중에 기한이 지나거나 다른 곳에서 바뀌면 저장하지 않는다
  app.reset('wb기한', '가상 교사', '0000');
  const s3 = (await request('/api/haru/staff/login', 'POST', { id: 'wb기한', password: '0000' })).body.token;
  const guard = app.db.prepare('UPDATE users SET must_change=0 WHERE id=? AND revision=? AND (must_change=0 OR temp_until=0 OR temp_until>?)');
  const rev = app.db.prepare('SELECT revision FROM users WHERE id=?').get('wb기한').revision;
  app.db.exec('BEGIN'); assert.equal(guard.run('wb기한', rev, Date.now() + 4 * 86400000).changes, 0); app.db.exec('ROLLBACK');   // 저장 시각이 기한 뒤면 0행
  app.db.exec('BEGIN'); assert.equal(guard.run('wb기한', rev - 1, Date.now()).changes, 0); app.db.exec('ROLLBACK');                 // 버전이 다르면 0행
  assert.equal((await request('/api/haru/staff/password', 'POST', { currentPassword: '0000', password: '3차시험비밀번호' }, s3)).status, 200);
  assert.equal(app.db.prepare('SELECT must_change FROM users WHERE id=?').get('wb기한').must_change, 0);
  // 새 4: /haru/ 로 시작하지 않는 주소는 허용 목록과 같은 길이라도 내주지 않는다
  assert.equal((await request('/xxxxx/index.html')).status, 404);
  console.log('haru-local: ok');
} finally {
  await new Promise(resolve => app.server.close(resolve));
  app.db.close();
  await rm(dir, { recursive: true, force: true });
}

// 새 1: 기한 칸이 이미 있는 DB 에서도, 처음 암호를 안 바꾼 무기한(0) 행은 다시 열 때 기한이 걸린다
{
  const d2 = await mkdtemp(path.join(os.tmpdir(), 'haru-local-db-'));
  const c2 = { privateDir: path.join(d2, 'private'), dataDir: path.join(d2, 'data'), port: 0, publicOrigin: 'https://haru.example.test' };
  const a = await createStaffServer(c2);
  a.seed('wb옛계정', '가상', '0000'); a.seed('wb바꾼계정', '가상', '0000');
  a.db.prepare("UPDATE users SET temp_until=0").run();
  a.db.prepare("UPDATE users SET must_change=0 WHERE id='wb바꾼계정'").run();
  a.server.close(); a.db.close();
  const b = await createStaffServer(c2);
  const rows = Object.fromEntries(b.db.prepare('SELECT id,temp_until FROM users').all().map(r => [r.id, r.temp_until]));
  assert.ok(rows['wb옛계정'] > Date.now());
  assert.equal(rows['wb바꾼계정'], 0);
  b.server.close(); b.db.close();
  await rm(d2, { recursive: true, force: true });
}
