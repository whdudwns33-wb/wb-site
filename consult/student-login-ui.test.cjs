'use strict';
// 학생도 같은 로그인 칸을 쓴다: 원장·관리 선생님 계정이 401이면 학생 계정으로 확인한다.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const login = html.match(/case 'login': \{[\s\S]*?\n\s*break;\n\s*}/)?.[0] || '';
const finish = html.slice(html.indexOf('async function finishStudentLogin'), html.indexOf('async function openStudentLoginAccount'));

test('admin 401 falls back to the student login and 0000 asks for a new password first', () => {
  assert.match(login, /Number\(e && e\.status\) !== 401\) throw e/);
  assert.match(login, /sync\.loginStudent\(Object\.assign\(\{ action: 'login'/);
  assert.match(login, /student\.mustChange\) \{ studentPasswordChangeModal/);
  assert.match(html, /action: 'change_password', loginId: pending\.loginId/);
  // 관리자 토큰은 사전 동기화가 끝난 뒤에만 받는다. 사전 동기화가 실패하면 학생 계정만 확인하고 관리자 로그인은 하지 않는다.
  assert.ok(login.indexOf('prepareAuthSwitch()') < login.indexOf('sync.loginAdmin(loginId, password)'));
  assert.match(login, /if \(prepareError\) \{\s*try \{ await asStudent\(\); return; \}\s*catch \(e\) \{ if \(Number\(e && e\.status\) === 401\) throw prepareError; throw e; \}/);
  assert.match(html, /previousTokenHashes: hashes/);
  // 미전송 기록이 있으면 그 주인 학생만 로그인하도록 서버에 알린다(기기 연결 전에 거절).
  assert.match(login, /const guard = studentLoginUnsentGuard\(\)/);
  assert.match(html, /return \{ expectStudentId: cached \};/);
});

test('student login keeps unsent records and switches cache like a student link', () => {
  assert.match(finish, /!same && sync\.collect\(/);
  assert.match(finish, /searchParams\.set\('u', staffId\)/);
  assert.match(finish, /resetStudentLinkCache\(d\.token\)/);
  assert.match(html, /'studentloginopen', 'studentloginset', 'studentloginreset', 'studentloginunlock'/);
});

test('unsent records count as a student\'s only when this device holds student link auth alone', () => {
  const guard = html.slice(html.indexOf('function studentLoginUnsentGuard'), html.indexOf('/** 학생 링크 연결(connectStudentLink)과 같은 순서'));
  assert.match(guard, /session\.isStaffLink && !!settings\.myToken &&\s*!settings\.adminToken && !settings\.managerToken && !settings\.syncSecret/);
  assert.match(guard, /const cached = studentAuthOnly \? session\.staffId : ''/);
  assert.doesNotMatch(guard, /state\.staff \|\| \[\]\)\.length === 1/); // 캐시에 학생 한 명뿐이라는 것만으로 작성자를 정하지 않는다
});
