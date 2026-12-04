'use strict';
/* 국어브레인 → 내신 작전표 연결 코드 (node naesin-ko/planner-link.test.cjs)
 * 약속: 내신 작전표 저장소 docs/브레인-연결.md 3절. 작전표는 WBPLAN1: + base64url(UTF-8 JSON) 을 받는다.
 * 시험일 · 범위 · 준비도 · 가장 빈 축과 그 할 일만 보내고, 작품 본문 · 문항 · 학생 코드는 넣지 않는다. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

let passed = 0;
const t = (name, fn) => { fn(); passed += 1; console.log('  ✓ ' + name); };
const app = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const js = app.slice(app.indexOf('<script>', app.indexOf('</style>')) + 8, app.lastIndexOf('</script>'));
function body(name) {
  const at = js.indexOf('function ' + name + '(');
  assert.ok(at >= 0, name + ' 함수를 못 찾았다');
  let i = js.indexOf('{', at), d = 0;
  for (let k = i; k < js.length; k += 1) {
    if (js[k] === '{') d += 1;
    else if (js[k] === '}') { d -= 1; if (!d) return js.slice(i, k + 1); }
  }
  throw new Error(name + ' 의 끝을 못 찾았다');
}
/* 작전표가 받는 바로가기 주소(작전표 app.js RE_LINK_URL 과 같음) */
const RE_LINK_URL = /^https?:\/\/(localhost|127\.0\.0\.1|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|[a-z0-9-]+\.local|([a-z0-9-]+\.)+wbcowork\.com|wb-reading\.whdudwns33\.workers\.dev)(:\d{2,5})?(\/[A-Za-z0-9._~\/-]*)?$/i;

function run(S, rd, loc) {
  const ctx = {
    S, readyNow: () => rd, canonWorks: () => (S.noCanon ? [] : [{ workId: 'w1' }]), location: loc || { protocol: 'http:', origin: 'http://192.168.0.10:18891', pathname: '/naesin-ko/' },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'), unescape, encodeURIComponent, JSON, Date,
    esc: (x) => String(x), btn: (a, l) => '<button data-act="' + a + '">' + l + '</button>'
  };
  vm.runInNewContext('function unitLabel(id) ' + body('unitLabel') + '\nfunction gradeOf(g) ' + body('gradeOf') +
    '\nfunction plannerCode() ' + body('plannerCode') + '\nfunction plannerCardHtml() ' + body('plannerCardHtml') +
    '\nout = { code: plannerCode(), card: plannerCardHtml() };', ctx);
  return ctx.out;
}
function decode(code) {
  assert.ok(code.startsWith('WBPLAN1:') && /^WBPLAN1:[A-Za-z0-9_-]+$/.test(code), '코드 모양이 다르다');
  let b = code.slice(8).replace(/-/g, '+').replace(/_/g, '/'); while (b.length % 4) b += '=';
  return JSON.parse(Buffer.from(b, 'base64').toString('utf8'));
}
const rd = { score: 62, weak: 'essay', parts: [{ key: 'read', label: '작품 읽기', act: '작품 탭에서 1단계 읽기', rate: 1 }, { key: 'essay', label: '서술형', act: '작품 탭 5단계 서술형', rate: 0.2 }] };
const S = { code: 'S123', pack: { grade: '중2', works: [{ title: '작품 본문 제목', text: '본문' }] }, exam: { examDate: '2026-12-15', packIds: ['2022-a-m2-1-U1', '2022-a-m2-1-U2'] }, packIds: ['2022-a-m2-1-U1', '2022-a-m2-1-U2'], packId: '2022-a-m2-1-U1' };
const S1 = Object.assign({}, S, { packIds: ['2022-a-m2-1-U1'], exam: { examDate: '2026-12-15', packIds: ['2022-a-m2-1-U1'] } });

t('코드는 작전표 약속 모양 — 앱 · 학년 · 시험일 · 범위 · 준비도 · 약점(한 단원)', () => {
  const o = decode(run(S1, rd).code), s = o.subjects[0];
  assert.strictEqual(o.app, 'wb-brain-ko'); assert.strictEqual(o.level, 'mid'); assert.strictEqual(o.grade, 2);
  assert.strictEqual(s.kind, 'kor'); assert.strictEqual(s.name, '국어'); assert.strictEqual(s.date, '2026-12-15');
  assert.strictEqual(s.scope, '1단원'); assert.strictEqual(s.ready, 62); assert.strictEqual(s.weak, '서술형');
  assert.strictEqual(s.summary, '준비도 62 · 가장 빈 곳: 서술형');
});
t('범위가 여러 단원이면 지금 단원 값을 과목 준비도로 보내지 않고 어느 단원 값인지 적음', () => {
  const s = decode(run(S, rd).code).subjects[0];
  assert.strictEqual(s.scope, '1단원, 2단원'); assert.strictEqual(s.ready, null); assert.strictEqual(s.weak, '');
  assert.strictEqual(s.summary, '1단원 준비도 62 · 가장 빈 곳: 서술형');
  assert.ok(s.tasks[0].why.startsWith('1단원 준비도에서'), '할 일 이유에 어느 단원 값인지 적음');
});
t('할 일은 하나 — 오늘 화면 안내대로(무엇을 할지는 그날 앱이), 약점은 이유에만', () => {
  const s = decode(run(S1, rd).code).subjects[0];
  assert.deepStrictEqual(s.tasks.map((x) => x.t), ['국어브레인 오늘 화면 안내대로 공부하기']);
  const x = s.tasks[0];
  assert.ok(x.why.includes('서술형') && x.why.includes('브레인덤프로 복습') && !x.why.includes('성취도'));
  assert.ok(x.m >= 10 && x.m <= 60); assert.deepStrictEqual(x.ph, [0, 1, 2, 3, 4]);
});
t('정본 작품이 없는 단원은 문제 탭 할 일만, 준비도는 없음으로', () => {
  const s = decode(run(Object.assign({}, S1, { noCanon: true }), { score: 0, weak: 'read', parts: [] }).code).subjects[0];
  assert.deepStrictEqual(s.tasks.map((x) => x.t), ['국어브레인 문제 탭의 배정 문제 풀기']);
  assert.strictEqual(s.ready, null); assert.strictEqual(s.summary, ''); assert.strictEqual(s.weak, '');
});
t('학생 코드 · 작품 본문 · 이름은 코드에 없음, 자신감 · 약점 키는 비움', () => {
  const raw = Buffer.from(run(S, rd).code.slice(8).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  assert.ok(!raw.includes('S123') && !raw.includes('작품 본문 제목') && !raw.includes('"student":"S'));
  const s = decode(run(S, rd).code).subjects[0];
  assert.deepStrictEqual(s.focus, []); assert.strictEqual(s.conf, null); assert.deepStrictEqual(s.mats, {});
});
t('바로가기 주소는 학생 화면 폴더 · 작전표가 받는 모양', () => {
  assert.strictEqual(decode(run(S, rd).code).url, 'http://192.168.0.10:18891/naesin-ko/');
  assert.ok(RE_LINK_URL.test(decode(run(S, rd).code).url));
  assert.strictEqual(decode(run(S, rd, { protocol: 'http:', origin: 'http://192.168.0.10:18891', pathname: '/naesin-ko/index.html' }).code).url, 'http://192.168.0.10:18891/naesin-ko/');
  assert.strictEqual(decode(run(S, rd, { protocol: 'file:', origin: 'null', pathname: '/x/index.html' }).code).url, '');
  /* 학생은 국어브레인을 워커 주소에서 연다 — 작전표 허용 목록에 그 한 곳이 들어 있다 */
  const wu = decode(run(S, rd, { protocol: 'https:', origin: 'https://wb-reading.whdudwns33.workers.dev', pathname: '/naesin-ko/' }).code).url;
  assert.strictEqual(wu, 'https://wb-reading.whdudwns33.workers.dev/naesin-ko/'); assert.ok(RE_LINK_URL.test(wu));
});
t('준비도가 없어도 코드는 만들어지고 준비도 칸은 비움', () => {
  const s = decode(run(S1, null).code).subjects[0];
  assert.strictEqual(s.ready, null); assert.strictEqual(s.weak, ''); assert.strictEqual(s.tasks.length, 1);
  const full = decode(run(S1, { score: 100, weak: 'essay', parts: [{ key: 'essay', label: '서술형', act: '작품 탭 5단계 서술형', rate: 1 }] }).code).subjects[0];
  assert.strictEqual(full.tasks.length, 1); assert.ok(!full.tasks[0].why.includes('가장 비어'), '다 채웠으면 빈 곳이라고 말하지 않음');
  assert.strictEqual(full.weak, ''); assert.strictEqual(full.summary, '준비도 100');
});
t('고1 은 공통국어로 보내 작전표 공통국어1 · 2 와 짝, 고2 · 3 은 국어', () => {
  const o = decode(run(Object.assign({}, S1, { pack: { grade: '고1' } }), rd).code);
  assert.strictEqual(o.level, 'high'); assert.strictEqual(o.grade, 1);
  assert.strictEqual(o.subjects[0].name, '공통국어'); assert.strictEqual(o.subjects[0].course, '공통국어');
  assert.strictEqual(decode(run(Object.assign({}, S1, { pack: { grade: '고2' } }), rd).code).subjects[0].name, '국어');
});
t('체험 모드 · 시험 배정 없음이면 카드를 보이지 않고, 코드 칸은 입력 칸이 아님(busy 오판 방지)', () => {
  assert.strictEqual(run(Object.assign({}, S, { demo: true }), rd).card, '');
  assert.strictEqual(run(Object.assign({}, S, { exam: null }), rd).card, '');
  const card = run(S, rd).card;
  assert.ok(card.includes('data-act="planner-code"') && !/<textarea|<input/.test(card));
});
t('오늘 화면에 카드가 있고 클릭이 코드 만들기로 이어짐', () => {
  assert.ok(/plannerCardHtml\(\)/.test(body('renderHome')));
  assert.ok(/a === 'planner-code'\) showPlannerCode\(\)/.test(body('renderHome')));
  /* 서술형 몫은 세션을 여는 문항과 같은 곳(S.pack.items)에서 센다 — 서술형 없는 팩에 '서술형 1'이 뜨지 않게(엔진 planDay) */
  assert.ok(/items: \(S\.pack && S\.pack\.items\) \|\| \[\]/.test(body('planPack')));
  /* 서술형 단추: 오늘 몫에서 오늘 낸 것을 뺀 남은 몫, 다 냈으면 '서술형 복습'(남은 몫과 복습을 구분) */
  const h = body('renderHome');
  assert.ok(/essayLeft = Math\.max\(0, p\.essay - essayDoneToday\(\)\.length\)/.test(h) && h.includes("'서술형 복습 · 15분'"));
  /* 지금 팩의 서술형만 · 오늘 낸 것만 센다(팩에서 빠진 문항의 옛 기록은 제외) */
  const dt = body('essayDoneToday');
  assert.ok(/S\.pack && S\.pack\.items/.test(dt) && /format === 'essay' && es\[i\.id\]/.test(dt) && /toDateString\(\) === today/.test(dt));
  /* 남은 몫을 누르면 오늘 안 낸 문항부터 */
  assert.ok(/if \(!onlyWork && plan\(\)\.essay > done\.length\) items = items\.filter\(function \(i\) \{ return done\.indexOf\(i\.id\) < 0; \}\)/.test(body('startEssay')), '남은 몫일 때만 안 낸 문항부터, 복습은 원래 순서');
  /* 화면을 열어 둔 채 날짜가 바뀌면 오늘 화면을 다시 그림(공부 · 입력 중이면 미룸) */
  const rd = body('redrawIfNewDay');
  assert.ok(/S\.tab !== 'home' \|\| busy\(true\)/.test(rd) && /setInterval\(redrawIfNewDay, 60000\)/.test(js) && /shownDay = new Date\(\)\.toDateString\(\);/.test(h));
  /* 오늘 큐가 다 비면 세션 카드가 브레인덤프를 안내 — 작전표 할 일이 막히지 않게 */
  assert.ok(/!n1 && !n2 && !p\.works\.length && !essayLeft && canonWorks\(\)\.length\) m\.push\('<div class="small"[^>]*>오늘 몫은 다 했어요/.test(body('renderHome')));
});

console.log('\n국어브레인 작전표 연결 ' + passed + '개 통과');
