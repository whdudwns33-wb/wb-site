'use strict';
/* 탐구브레인 → 내신 작전표 연결 코드 (node naesin-tg/planner-link.test.cjs)
 * 약속: 내신 작전표 저장소 docs/브레인-연결.md 3절. 작전표는 WBPLAN1: + base64url(UTF-8 JSON) 을 받는다.
 * 시험일과 과목만 보낸다. 단원 · 시험 이름은 선생님 자유 입력이라 범위 · 요약 · 제목은 비운다.
 * 학년은 서버가 시험 범위 전체(닫힌 것 포함)로 확정한 examGrade 만 쓴다. 준비도 점수가 없어 ready 는 null. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

let passed = 0;
const t = (name, fn) => { fn(); passed += 1; console.log('  ✓ ' + name); };
const app = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const js = app.slice(app.lastIndexOf('<script>') + 8, app.lastIndexOf('</script>'));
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
const PLAN_SUBJ = /var PLAN_SUBJ = [^;]+;/.exec(js)[0];
/* 작전표가 받는 바로가기 주소(작전표 app.js RE_LINK_URL 과 같음) */
const RE_LINK_URL = /^https?:\/\/(localhost|127\.0\.0\.1|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|[a-z0-9-]+\.local|([a-z0-9-]+\.)+wbcowork\.com|wb-reading\.whdudwns33\.workers\.dev)(:\d{2,5})?(\/[A-Za-z0-9._~\/-]*)?$/i;

const sh = (id, subject, unit, kind) => ({ id, title: '비밀 제목 ' + id, subject, grade: '중2', unit: unit || 'QA-STUDENT-77 단원', step: 2, kind: kind || 'test', count: 5, pages: 4 });
function home(o) {
  return Object.assign({
    today: '2026-12-02', exam: { examDate: '2026-12-16', title: 'QA-STUDENT-77 진도 시험' }, examGrade: '중2', examClosed: 0,
    sheets: [sh('a', 'science'), sh('b', 'science'), sh('n', 'science', '', 'note'), sh('c', 'social'), sh('x', 'history')],
    examIds: ['a', 'b', 'n', 'c'],
    progress: { a: { submitted: true, score: 4, total: 5, wrongOpen: 1 }, b: { drafted: 2 }, c: {}, x: {} },
    tasks: []
  }, o || {});
}
function run(H, loc) {
  const ctx = {
    S: { home: H }, location: loc || { protocol: 'https:', origin: 'https://wb-reading.whdudwns33.workers.dev', pathname: '/naesin-tg/' },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'), unescape, encodeURIComponent, JSON, Date
  };
  vm.runInNewContext(PLAN_SUBJ + '\nfunction examGrade() ' + body('examGrade') + '\nfunction planSubjects(g) ' + body('planSubjects') + '\nfunction plannerCode() ' + body('plannerCode') +
    '\nfunction plannerCardHtml() ' + body('plannerCardHtml') + '\nout = { card: plannerCardHtml(), code: S.home.exam ? plannerCode() : null };', ctx);
  return ctx.out;
}
function decode(code) {
  assert.ok(/^WBPLAN1:[A-Za-z0-9_-]+$/.test(code), '코드 모양이 다르다');
  let b = code.slice(8).replace(/-/g, '+').replace(/_/g, '/'); while (b.length % 4) b += '=';
  return JSON.parse(Buffer.from(b, 'base64').toString('utf8'));
}
const raw = (code) => Buffer.from(code.slice(8).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

t('코드는 작전표 약속 모양 — 앱 · 학년, 시험 범위 과목마다 하나(과제로만 받은 과목은 뺌)', () => {
  const o = decode(run(home()).code);
  assert.strictEqual(o.app, 'wb-brain-tg'); assert.strictEqual(o.level, 'mid'); assert.strictEqual(o.grade, 2); assert.strictEqual(o.made, '2026-12-02');
  assert.deepStrictEqual(o.subjects.map((s) => [s.name, s.kind, s.date]), [['과학', 'sci', '2026-12-16'], ['사회', 'soc', '2026-12-16']]);
});
t('자유 입력(시험 이름 · 단원 · 문제지 제목)과 학생 정보는 코드에 없고, 범위 · 요약 · 준비도 · 약점은 비움', () => {
  const H = home(); H.code = 'S123';
  const r = raw(run(H).code);
  assert.ok(!r.includes('QA-STUDENT-77') && !r.includes('비밀 제목') && !r.includes('S123') && !r.includes('"title"') && !r.includes('"student"'));
  const s = decode(run(H).code).subjects[0];
  assert.strictEqual(s.scope, ''); assert.strictEqual(s.summary, ''); assert.strictEqual(s.ready, null); assert.strictEqual(s.weak, '');
  assert.deepStrictEqual(s.focus, []); assert.strictEqual(s.conf, null); assert.deepStrictEqual(s.mats, {});
});
t('할 일은 하나 — 오늘 화면 안내대로, 다 푼 뒤 · 개념 자료뿐일 때 할 것까지 이유에', () => {
  const s = decode(run(home()).code).subjects[0];
  assert.deepStrictEqual(s.tasks.map((x) => x.t), ['탐구브레인 오늘 화면 안내대로 공부하기']);
  assert.deepStrictEqual(s.tasks[0].ph, [0, 1, 2, 3, 4]); assert.ok(s.tasks[0].m >= 10 && s.tasks[0].m <= 60);
  const w = s.tasks[0].why;
  assert.ok(w.includes('푼 문제지를 다시 열어') && w.includes('개념 자료뿐이면') && !w.includes('오답 탭'), '그날 다시 풀 수 없는 오답 탭으로 보내지 않음');
});
t('학년은 서버가 확정한 examGrade 만 — 비었거나 학년 하나가 아니면 코드를 만들지 않고 카드에 알림', () => {
  for (const examGrade of ['', undefined, '중1·2 공통', '중 2', '중4', '2']) {
    const r = run(home({ examGrade }));
    assert.strictEqual(r.code, null, String(examGrade)); assert.ok(r.card.includes('학년이 비었거나') && !r.card.includes('data-plan'));
  }
});
t('고1 은 통합과학 · 통합사회 · 한국사로 보내 작전표 공통과목과 짝, 고1 도덕은 뺌', () => {
  const H = home({ examGrade: '고1', sheets: [sh('a', 'science'), sh('c', 'social'), sh('h', 'history'), sh('e', 'ethics')], examIds: ['a', 'c', 'h', 'e'], progress: { a: {}, c: {}, h: {}, e: {} } });
  const o = decode(run(H).code);
  assert.strictEqual(o.level, 'high'); assert.strictEqual(o.grade, 1);
  assert.deepStrictEqual(o.subjects.map((s) => [s.name, s.date]), [['통합과학', '2026-12-16'], ['통합사회', '2026-12-16'], ['한국사', '2026-12-16']]);
  assert.ok(run(H).card.includes('도덕은 고1 공통과목이 아니라 코드에 들어가지 않으니'));
  /* 도덕만 열렸으면 빈 코드를 만들지 않고 직접 넣으라고 알림 */
  const eth = run(home({ examGrade: '고1', sheets: [sh('e', 'ethics')], examIds: ['e'], progress: { e: {} } }));
  assert.strictEqual(eth.code, null); assert.ok(eth.card.includes('작전표에서 과목과 시험일을 직접') && !eth.card.includes('data-plan'));
});
t('고2 · 3 은 과목 이름이 학교마다 달라 코드를 만들지 않고 작전표에서 직접 넣으라고 알림', () => {
  for (const examGrade of ['고2', '고3']) {
    const r = run(home({ examGrade }));
    assert.strictEqual(r.code, null); assert.ok(r.card.includes('고2 · 3은') && !r.card.includes('data-plan'));
  }
});
t('바로가기 주소는 학생 화면 폴더 · 작전표가 받는 모양', () => {
  const u = decode(run(home()).code).url;
  assert.strictEqual(u, 'https://wb-reading.whdudwns33.workers.dev/naesin-tg/'); assert.ok(RE_LINK_URL.test(u));
  assert.strictEqual(decode(run(home(), { protocol: 'file:', origin: 'null', pathname: '/x/index.html' }).code).url, '');
});
t('시험 배정이 없거나 범위가 비면 카드를 보이지 않고, 코드 칸은 입력 칸이 아님', () => {
  assert.strictEqual(run(home({ exam: null })).card, '');
  assert.strictEqual(run(home({ examIds: [] })).card, '');
  const card = run(home()).card;
  assert.ok(card.includes('data-plan="1"') && !/<textarea|<input/.test(card) && card.includes('열린 시험 범위 자료가 있는 과목만') && card.includes('시험 범위는 작전표에서 직접 적어요'));
  assert.ok(card.indexOf('plannerMsg') < card.indexOf('id="plannerCode"'), '복사 안내는 단추 바로 아래');
});
t('오늘 탭: 카드가 있고, 다 풀었거나 개념 자료뿐이어도(일부만 열려도) 그날 할 것을 안내', () => {
  const r = body('render');
  assert.ok(/\+ plannerCardHtml\(\);/.test(r));
  assert.ok(/\[data-plan\]/.test(js) && /if \(b\.dataset\.plan\) return showPlannerCode\(\);/.test(js));
  assert.ok(r.includes('시험 범위 문제지를 모두 풀었어요.') && r.includes('채점 결과와 견줘요') && r.includes('data-go="test">푼 문제지 열기'));
  assert.ok(r.includes('시험 범위는 개념 자료예요.') && r.includes('data-go="note">개념 자료 열기'));
  assert.ok(r.includes("H.examClosed ? '지금 열린 시험 범위 문제지는 다 풀었어요.") && r.includes("H.examClosed ? '지금 열린 시험 범위 자료는 개념 자료예요."), '일부만 열렸으면 다 풀었다고 하지 않음');
});

console.log('\n탐구브레인 작전표 연결 ' + passed + '개 통과');
