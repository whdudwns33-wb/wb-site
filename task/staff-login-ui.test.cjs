'use strict';
// 로그인 화면 하나: 숫자 4자리는 직원(/staff-login), 그 밖은 관리자(/task-account).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const source = html.slice(html.indexOf('function loginTimeoutSignal'), html.indexOf('function directorSettingsHtml'));

function runtime(responses) {
  const fields = {}, calls = [], session = new Map(), replaced = [];
  const context = vm.createContext({
    IS_KAKAO_IN_APP: false, taskLoginLink: () => 'https://sync.example/task/', SYNC_URL: 'https://sync.example', SYNC_APP: 'task', AbortSignal: {}, AbortController, setTimeout, window: { crypto: require('node:crypto').webcrypto },
    $: sel => fields[sel] || (fields[sel] = { value: '', textContent: '' }),
    esc: String, render() {}, toast() {}, startSyncSession() {},
    session: { unlock() {}, lock() {} },
    localStorage: { length: 1, key: () => 'wb_taskboard_person_v1_staff-1', getItem: () => JSON.stringify({ settings: { myToken: 'old-device' } }) },
    sessionStorage: { getItem: k => session.get(k) || null, setItem: (k, v) => session.set(k, v), removeItem: k => session.delete(k) },
    location: { pathname: '/task/', replace: url => replaced.push(url) },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      const data = responses.shift();
      return { ok: data.ok !== false, json: async () => data };
    }
  });
  context.crypto = require('node:crypto').webcrypto; context.TextEncoder = TextEncoder;
  vm.runInContext(source + ';globalThis.directorAction=directorAction;globalThis.lockHtml=directorLockHtml;', context);
  return { context, fields, calls, session, replaced };
}

test('four-digit password logs a teacher in, changes 0000, and hands the device to the staff page', async () => {
  const rt = runtime([{ ok: true, mustChange: true }, { ok: true, staffId: 'staff-1', token: 'new-device', workSession: 'w'.repeat(64) }]);
  rt.fields['#directorId'] = { value: ' wb김선생 ' };
  rt.fields['#directorPassword'] = { value: '0000' };
  await rt.context.directorAction('directorlogin', { disabled: false });
  assert.equal(rt.calls[0].url, 'https://sync.example/staff-login');
  const oldHash = require('node:crypto').createHash('sha256').update('old-device').digest('hex');
  assert.deepEqual([...rt.calls[0].body.previousTokenHashes], [oldHash]);
  assert.equal(JSON.stringify(rt.calls[0].body).includes('old-device'), false); // 원문 토큰은 보내지 않는다
  assert.match(rt.context.lockHtml(), /새 비밀번호 정하기/);
  rt.fields['#staffNewPin'] = { value: '1357' };
  rt.fields['#staffNewPinConfirm'] = { value: '1357' };
  await rt.context.directorAction('staffchangepin', { disabled: false });
  assert.equal(rt.calls[1].body.action, 'change_pin');
  assert.equal(rt.calls[1].body.pin, '0000');
  assert.equal(rt.calls[1].body.newPin, '1357');
  assert.deepEqual(JSON.parse(rt.session.get('wb_task_login_device')), { staffId: 'staff-1', token: 'new-device' });
  assert.equal(rt.session.get('wb_staff_work_session_v1_staff-1'), 'w'.repeat(64));
  assert.deepEqual(rt.replaced, ['/task/?u=staff-1']);
});

test('a four-digit password that is not a staff id falls back to the director login', async () => {
  const rt = runtime([{ ok: false, code: 'STAFF_LOGIN_FAILED', error: 'x' }, { ok: true, token: 't', authRole: 'admin' }]);
  rt.fields['#directorId'] = { value: 'whdudwns33' };
  rt.fields['#directorPassword'] = { value: '1234' };
  await rt.context.directorAction('directorlogin', { disabled: false });
  assert.deepEqual(rt.calls.map(c => c.url), ['https://sync.example/staff-login', 'https://sync.example/task-account']);
});

test('longer passwords still use the director account login', async () => {
  const rt = runtime([{ ok: true, token: 't', authRole: 'admin' }]);
  rt.fields['#directorId'] = { value: 'whdudwns33' };
  rt.fields['#directorPassword'] = { value: 'long-password' };
  await rt.context.directorAction('directorlogin', { disabled: false });
  assert.equal(rt.calls[0].url, 'https://sync.example/task-account');
  assert.equal(rt.replaced.length, 0);
});

test('the single login card replaced the separate admin card and boot absorbs the handed device token', () => {
  assert.doesNotMatch(html, /card-title">관리자 로그인</);
  assert.match(html, /sessionStorage\.getItem\('wb_task_login_device'\)/);
  assert.match(html, /handed\.staffId === SAFE_SCOPE_ID/);
});

test('login still sends its request on an old browser without AbortSignal.timeout', async () => {
  const rt = runtime([{ ok: true, mustChange: true }]);
  rt.fields['#directorId'] = { value: 'wb김선생' };
  rt.fields['#directorPassword'] = { value: '0000' };
  await rt.context.directorAction('directorlogin', { disabled: false });
  assert.equal(rt.calls.length, 1);
  assert.equal(rt.calls[0].url, 'https://sync.example/staff-login');
  assert.doesNotMatch(html, /signal: AbortSignal\.timeout\(/);
});

test('the login card inside KakaoTalk sends users to an external browser instead of logging in there', () => {
  const rt = runtime([]);
  rt.context.IS_KAKAO_IN_APP = true;
  const card = rt.context.lockHtml();
  assert.match(card, /kakaotalk:\/\/web\/openExternal\?url=https%3A%2F%2Fsync\.example%2Ftask%2F/);
  assert.doesNotMatch(card, /id="directorPassword"/);
});
