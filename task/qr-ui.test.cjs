const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const qr = require('./qr-core.js');

test('qr module is loaded by the app', () => {
  assert.ok(/<script src="\.\/qr-core\.js\?v=/.test(html), 'script tag with cache-busting version');
});

test('staff admin no longer renders QR or personal link issuing buttons', () => {
  // 2026-12-02 대표 결정: QR · 개인 링크 발급을 없애고 아이디 · 출근 비밀번호로만 새 기기를 연결한다.
  for (const act of ['qrlink', 'copylink', 'alllinks', 'handoffqr', 'personaldeviceqr']) {
    assert.doesNotMatch(html, new RegExp('data-act="' + act + '"'), act + ' 버튼이 화면에 없어야 한다');
  }
  assert.match(html, /연락처 · 로그인 관리 → 아이디 만들기/);
});

test('every QR action still in the markup has a handler', () => {
  ['copylinktext'].forEach(a => {
    assert.ok(html.includes('data-act="' + a + '"'), a + ' is rendered');
    assert.ok(html.includes("case '" + a + "':"), a + ' has a handler');
  });
});

test('staff popups use one browser-independent fixed layer and stay on the current tab', () => {
  assert.match(html, /<div id="modalHost" class="modal"[\s\S]{0,100}role="dialog"[\s\S]{0,100}hidden><\/div>/);
  assert.match(html, /host\.hidden = false/);
  assert.match(html, /setModalBackgroundInert\(true\)/);
  assert.match(html, /<\/main>[\s\S]{0,180}<div id="toast"[\s\S]{0,180}<div id="modalHost"/, 'popup is outside the rerendered view');
  assert.doesNotMatch(html, /v\.appendChild\(modalHost\)/, 'rendering a screen must never remove or move the popup');
  assert.match(html, /\.modal:not\(\[hidden\]\) \{ display: grid; \}/);
  assert.doesNotMatch(html, /showModal\(|<dialog/);
  const modalFn = html.match(/function modal\(title, bodyHtml, footHtml\) \{[\s\S]*?\n\}/);
  assert.ok(modalFn, 'shared modal function found');
  assert.doesNotMatch(modalFn[0], /\bgo\(|location\.hash|route\s*=/, 'opening a popup must not navigate away');
  const manageFn = html.match(/function manageTasks\(staffId\) \{[\s\S]*?\n\}/);
  assert.ok(manageFn, 'instruction-list popup found');
  assert.match(manageFn[0], /modal\(/, 'instruction list uses the same top-layer popup');
});

test('stale tablet pages automatically reload one cache-busted version', () => {
  assert.match(html, /const VERSION_RELOAD_KEY = 'wb_task_version_reload'/);
  assert.match(html, /sessionStorage\.getItem\(VERSION_RELOAD_KEY\) !== d\.v/);
  assert.match(html, /sessionStorage\.setItem\(VERSION_RELOAD_KEY, d\.v\)[\s\S]{0,100}reloadVersion\(d\.v\)/);
  assert.match(html, /next\.searchParams\.set\('v', version\)/);
  assert.match(html, /location\.replace\(next\.pathname \+ next\.search \+ next\.hash\)/, 'personal u and route hash are preserved');
});

test('a popup cannot follow the user from staff management to the dashboard', () => {
  const go = html.match(/function go\(r\) \{[\s\S]*?\n\}/)?.[0] || '';
  const hash = html.match(/window\.addEventListener\('hashchange',[\s\S]*?\n\}\);/)?.[0] || '';
  assert.match(go, /closeModal\(\)/);
  assert.ok(go.indexOf('closeModal()') < go.indexOf('route = r'));
  assert.match(hash, /closeModal\(\)[\s\S]{0,80}route = r/);
});

/* 링크는 1회용 코드를 담는다. 코드를 먼저 발급하지 않으면 이미 소모된
   링크가 QR에 박혀 태블릿에서 연결이 안 된다. */
test('the QR is drawn only after a fresh code is issued', () => {
  const handler = html.match(/case 'qrlink': \{[\s\S]*?\n    \}/);
  assert.ok(handler, 'qrlink handler found');
  const body = handler[0];
  assert.ok(body.includes('issueLinkCode(id)'), 'issues a code first');
  assert.ok(body.indexOf('issueLinkCode(id)') < body.indexOf('showLinkQr'), 'issue before draw');
  assert.ok(body.includes('.catch('), 'a failed issue must not leave a stale modal');
  assert.ok(/\.catch\([\s\S]*?closeModal\(\)/.test(body), 'closes the waiting modal on failure');
});

test('the QR view falls back to copying when the code cannot be scanned', () => {
  const fn = html.match(/function showLinkQr\(s\) \{[\s\S]*?\n\}\n/);
  assert.ok(fn, 'showLinkQr found');
  assert.ok(fn[0].includes('copylinktext'), 'offers a copy fallback');
  assert.ok(fn[0].includes('window.WBQRCore'), 'reads the shared encoder');
  assert.ok(/if \(!core\)/.test(fn[0]), 'survives the module failing to load');
  assert.ok(fn[0].includes('try {'), 'an encode failure must not blank the screen');
});

test('the QR view warns about one-time use and shows the granted role', () => {
  const fn = html.match(/function showLinkQr\(s\) \{[\s\S]*?\n\}\n/)[0];
  assert.ok(fn.includes('한 번만'), '1회용이라는 점을 알려야 재사용 시도를 막는다');
  assert.ok(fn.includes('원장 화면은 열지 마세요'), '태블릿에 관리 비밀번호가 남는 문제');
  assert.ok(fn.includes('관리 담당 권한 포함'));
  assert.ok(fn.includes('일반 직원 권한'));
});

test('managers no longer get a tablet QR; new devices connect by id login', () => {
  assert.doesNotMatch(html, /내 관리 담당 태블릿 QR/);
  assert.match(html, /새 기기는 그 기기에서 아이디와 출근 비밀번호로 로그인하면 연결됩니다/);
  assert.match(html, /case 'handoffqr':[\s\S]{0,120}createVerifiedHandoffLink\(true\)/);
  const fn = html.match(/async function createVerifiedHandoffLink\(asQr\)[\s\S]*?\n\}/)?.[0] || '';
  assert.match(fn, /storeLinkCode\(session\.staffId, issued\.code, issued\.expiresAt, issued\.authRole\)/);
  assert.match(fn, /showLinkQr\(staff\)/);
});

/* 실제 개인 링크 길이가 지원 범위에 드는지 — 못 들면 버튼이 늘 실패한다. */
test('a real personal link encodes within the supported versions', () => {
  const link = 'https://wb-academy.pages.dev/task/?u=' + '0123456789abcdef'.repeat(2) + '-abcd' +
    '#c=' + 'A'.repeat(48);
  const out = qr.encode(link);
  assert.ok(out.version <= 10, '버전 ' + out.version + ' — 표 범위 안');
  assert.ok(out.size <= 57, '한 화면에 들어가는 크기');
  const svg = qr.toSvg(out, { size: 268 });
  assert.ok(svg.length < 60000, 'SVG가 모달에 넣기에 과하지 않다');
});

test('old links opened inside KakaoTalk send users to the id login in an external browser', () => {
  const view = html.slice(html.indexOf('function viewPersonAccess()'), html.indexOf('const canRetry = !problem || problem.retryable;'));
  // 카카오톡 안에서 로그인하지 않고 기본 브라우저(Safari · Chrome)로 로그인 화면을 연다.
  assert.match(view, /IS_KAKAO_IN_APP[\s\S]*QR · 개인 링크 연결은 끝났습니다[\s\S]*href="kakaotalk:\/\/web\/openExternal\?url=' \+ encodeURIComponent\(taskLoginLink\(\)\)/);
  assert.match(view, /data-act="copyloginlink"/);
  assert.match(html, /case 'copyloginlink': copy\(taskLoginLink\(\)/);
  assert.doesNotMatch(view, /원본 개인 링크 복사/);
});
