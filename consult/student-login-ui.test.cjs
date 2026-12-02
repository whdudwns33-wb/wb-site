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
  assert.match(login, /sync\.loginStudent\(\{ action: 'login'/);
  assert.match(login, /student\.mustChange\) \{ studentPasswordChangeModal/);
  assert.match(html, /action: 'change_password', loginId: pending\.loginId/);
  // 학생 경로는 사전 동기화 없이, 관리자 경로만 로그인 성공 뒤 동기화한다.
  assert.ok(login.indexOf('prepareAuthSwitch()') > login.indexOf('finishStudentLogin(student)'));
  assert.match(html, /previousTokenHashes: hashes/);
});

test('student login keeps unsent records and switches cache like a student link', () => {
  assert.match(finish, /!same && sync\.collect\(/);
  assert.match(finish, /searchParams\.set\('u', staffId\)/);
  assert.match(finish, /resetStudentLinkCache\(d\.token\)/);
  assert.match(html, /'studentloginopen', 'studentloginset', 'studentloginreset', 'studentloginunlock'/);
});
