'use strict';
/* 내신브레인(영어) → 내신 작전표 연결 코드 (node naesin/planner-link.test.cjs)
 * 약속: 내신 작전표 저장소 docs/브레인-연결.md 3절. 작전표는 WBPLAN1: + base64url(UTF-8 JSON) 을 받는다.
 * 시험일 · 범위(과) · 세 지표 요약 · 가장 낮은 지표와 그 할 일만 보내고, 본문 · 단어 · 학생 코드는 넣지 않는다.
 * 영어에는 0~100 준비도가 없어 ready 는 null(지표를 합쳐 점수를 지어내지 않음). */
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
const planTask = js.slice(js.indexOf('var PLAN_TASK'), js.indexOf('};', js.indexOf('var PLAN_TASK')) + 2);
const RE_LINK_URL = /^https?:\/\/(localhost|127\.0\.0\.1|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|[a-z0-9-]+\.local|([a-z0-9-]+\.)+wbcowork\.com|wb-reading\.whdudwns33\.workers\.dev)(:\d{2,5})?(\/[A-Za-z0-9._~\/-]*)?$/i;

function run(o) {
  const ctx = Object.assign({
    pack: { grade: '중2', words: [{ w: 'secretword' }], sentences: [{ en: 'secret sentence' }] }, demoMode: false, examServer: { examDate: '2026-12-16', packIds: ['p5', 'p6'] },
    ids: ['p5', 'p6'], location: { protocol: 'http:', origin: 'http://192.168.0.10:18890', pathname: '/naesin/' },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'), unescape, encodeURIComponent, JSON, Date, mode: 'home'
  }, o || {});
  /* 학생이 성취도 탭에서 바꾼 날짜(exam())는 코드에 쓰지 않는다 — 다르게 두어 확인 */
  ctx.exam = () => ({ examDate: '2026-12-20' }); ctx.rangeIds = () => ctx.ids; ctx.lessonLabel = (id) => 'L' + id.slice(1);
  ctx.pct = (a, b) => b ? Math.round(a / b * 100) : 0;
  ctx.rsIn = ctx.rs === undefined ? { word: { reached: 72, total: 100 }, sentence: { interpreted: 4, memorized: 1, total: 10 } } : ctx.rs;
  vm.runInNewContext(planTask + '\nfunction gradeOf(g) ' + body('gradeOf') + '\nfunction plannerExam() ' + body('plannerExam') +
    '\nfunction plannerCode(rs, mode) ' + body('plannerCode') + '\nfunction plannerCardHtml(rs, mode) ' + body('plannerCardHtml') +
    '\nout = { code: plannerCode(rsIn, mode), card: plannerCardHtml(rsIn, mode) };', ctx);
  return ctx.out;
}
function decode(code) {
  assert.ok(/^WBPLAN1:[A-Za-z0-9_-]+$/.test(code), '코드 모양이 다르다');
  let b = code.slice(8).replace(/-/g, '+').replace(/_/g, '/'); while (b.length % 4) b += '=';
  return JSON.parse(Buffer.from(b, 'base64').toString('utf8'));
}

t('코드는 작전표 약속 모양 — 앱 · 학년 · 시험일 · 범위 · 약점, 준비도는 비움', () => {
  const o = decode(run().code), s = o.subjects[0];
  assert.strictEqual(o.app, 'wb-brain-en'); assert.strictEqual(o.level, 'mid'); assert.strictEqual(o.grade, 2);
  assert.strictEqual(s.kind, 'eng'); assert.strictEqual(s.name, '영어');
  assert.strictEqual(s.scope, 'L5, L6'); assert.strictEqual(s.ready, null); assert.strictEqual(s.weak, '백지 영작');
  assert.strictEqual(s.summary, '단어 72% · 본문 해석 40% · 백지 영작 10%');
});
t('시험일은 선생님 배정(서버)만 — 학생이 바꾼 날짜 · 자율 학습 전환은 쓰지 않음', () => {
  assert.strictEqual(decode(run().code).subjects[0].date, '2026-12-16');
  assert.strictEqual(run({ examServer: { examDate: '2026-12-16', mode: 'practice' } }).card, '');
  assert.strictEqual(decode(run({ examServer: null }).code).subjects[0].date, '');
});
t('할 일은 가장 낮은 지표에 맞추고 늘 2~3개, 작전표 구간 번호(0~4) 안', () => {
  const s = decode(run().code).subjects[0];
  assert.strictEqual(s.tasks[0].t, '본문 백지에 쓰고 원문과 맞춰 보기'); assert.strictEqual(s.tasks.length, 3);
  s.tasks.forEach((x) => { assert.ok(x.t && x.t.length <= 80 && x.why && x.m >= 10 && x.m <= 60); assert.ok(x.ph.length && x.ph.every((p) => p >= 0 && p <= 4)); });
  assert.strictEqual(decode(run({ rs: { word: { reached: 10, total: 100 }, sentence: { interpreted: 9, memorized: 8, total: 10 } } }).code).subjects[0].tasks[0].t, '단어 가리고 뜻 말하기');
  assert.strictEqual(decode(run({ rs: { word: { reached: 0, total: 0 }, sentence: { interpreted: 0, memorized: 0, total: 0 } } }).code).subjects[0].tasks.length, 2, '지표가 없어도 할 일 2개');
});
t('진단 전 · 문제 전용 화면에서도 시험일 · 범위와 그 화면에서 할 일을 보냄', () => {
  const d = decode(run({ rs: null, mode: 'diag' }).code).subjects[0];
  assert.strictEqual(d.date, '2026-12-16'); assert.strictEqual(d.tasks[0].t, '내신브레인 진단 평가 2분 하기'); assert.strictEqual(d.summary, ''); assert.strictEqual(d.weak, '');
  assert.deepStrictEqual(d.tasks[0].ph, [0, 1, 2, 3, 4], '진단은 마지막 구간에서 시작해도 일정에 들어감');
  const q = decode(run({ rs: null, mode: 'questions', pack: { grade: '고1', contentMode: 'questions', words: [], sentences: [], items: [{}] } }).code).subjects[0];
  assert.strictEqual(q.tasks[0].t, '배정 문제 풀고 틀린 문제 다시 풀기');
  assert.ok(!q.tasks.some((x) => /백지|본문/.test(x.t)), '문제 전용 팩에 본문 백지 점검을 보내지 않음');
  assert.ok(q.tasks.some((x) => x.t === '틀린 문제 해설 가리고 다시 풀기'));
  assert.ok(run({ rs: null, mode: 'diag' }).card.includes('plannerBtn') && run({ rs: null, mode: 'questions' }).card.includes('plannerBtn'));
});
t('배정 범위 일부를 못 열었으면 범위를 보내지 않고 카드에 알림', () => {
  const part = run({ ids: ['p5'], examServer: { examDate: '2026-12-16', packIds: ['p5', 'p6'] } });
  assert.strictEqual(decode(part.code).subjects[0].scope, ''); assert.ok(part.card.includes('범위는 작전표에서 직접 확인'));
  assert.strictEqual(decode(run().code).subjects[0].scope, 'L5, L6'); assert.ok(!run().card.includes('직접 확인'));
});
t('본문 · 단어는 코드에 없고 자신감 · 약점 키는 비움', () => {
  const raw = Buffer.from(run().code.slice(8).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  assert.ok(!raw.includes('secretword') && !raw.includes('secret sentence'));
  const s = decode(run().code).subjects[0];
  assert.deepStrictEqual(s.focus, []); assert.strictEqual(s.conf, null); assert.deepStrictEqual(s.mats, {});
});
t('고1 은 공통영어로 보내 작전표 공통영어1 · 2 와 짝', () => {
  const o = decode(run({ pack: { grade: '고1' } }).code);
  assert.strictEqual(o.level, 'high'); assert.strictEqual(o.grade, 1); assert.strictEqual(o.subjects[0].name, '공통영어');
  assert.strictEqual(decode(run({ pack: { grade: '고3' } }).code).subjects[0].name, '영어');
});
t('바로가기 주소는 학생 화면 폴더 · 작전표가 받는 모양', () => {
  const u = decode(run().code).url;
  assert.strictEqual(u, 'http://192.168.0.10:18890/naesin/'); assert.ok(RE_LINK_URL.test(u));
  assert.strictEqual(decode(run({ location: { protocol: 'file:', origin: 'null', pathname: '/a/index.html' } }).code).url, '');
});
t('체험 모드 · 시험 배정 없음이면 카드를 보이지 않고, 코드 칸은 입력 칸이 아님', () => {
  assert.strictEqual(run({ demoMode: true }).card, '');
  assert.strictEqual(run({ examServer: null }).card, '');
  const card = run().card;
  assert.ok(card.includes('id="plannerBtn"') && !/<textarea|<input/.test(card));
});
t('오늘 화면 세 갈래(지표 · 진단 전 · 문제 전용)에 카드가 있고 단추가 이어짐', () => {
  const h = body('renderHome');
  assert.ok(/plannerCardHtml\(rs, 'home'\)/.test(h) && /wirePlanner\(rs, 'home'\)/.test(h));
  assert.ok(/plannerCardHtml\(null, 'diag'\)/.test(h) && /wirePlanner\(null, 'diag'\)/.test(h));
  assert.ok(/plannerCardHtml\(null,'questions'\)/.test(h) && /wirePlanner\(null,'questions'\)/.test(h) && /\$\('workPane'\)/.test(h));
});

console.log('\n내신브레인 작전표 연결 ' + passed + '개 통과');
