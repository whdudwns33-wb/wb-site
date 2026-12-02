'use strict';
/* 탐구브레인 → 내신 작전표 연결 코드 (node naesin-tg/planner-link.test.cjs)
 * 약속: 내신 작전표 저장소 docs/브레인-연결.md 3절. 작전표는 WBPLAN1: + base64url(UTF-8 JSON) 을 받는다.
 * 시험일 · 범위(단원) · 푼 정도만 보내고, 학생 코드 · 문제지 지면 · 정답은 넣지 않는다. 준비도 점수가 없어 ready 는 null. */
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

const sh = (id, subject, grade, unit, kind) => ({ id, title: '비밀 제목 ' + id, subject, grade, unit, step: 2, kind: kind || 'test', count: 5, pages: 4 });
function home(o) {
  return Object.assign({
    today: '2026-12-02', exam: { examDate: '2026-12-16', title: '2학기 기말고사' },
    sheets: [sh('a', 'science', '중2', 'Ⅴ 전기'), sh('b', 'science', '중2', 'Ⅵ 자기'), sh('n', 'science', '중2', 'Ⅴ 전기', 'note'),
      sh('c', 'social', '중2', 'Ⅳ 인구'), sh('x', 'history', '중2', '과제만')],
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
  vm.runInNewContext(PLAN_SUBJ + '\nfunction gradeOf(g) ' + body('gradeOf') + '\nfunction plannerCode() ' + body('plannerCode') +
    '\nfunction plannerCardHtml() ' + body('plannerCardHtml') + '\nout = { card: plannerCardHtml(), code: S.home.exam ? plannerCode() : null };', ctx);
  return ctx.out;
}
function decode(code) {
  assert.ok(/^WBPLAN1:[A-Za-z0-9_-]+$/.test(code), '코드 모양이 다르다');
  let b = code.slice(8).replace(/-/g, '+').replace(/_/g, '/'); while (b.length % 4) b += '=';
  return JSON.parse(Buffer.from(b, 'base64').toString('utf8'));
}

t('코드는 작전표 약속 모양 — 앱 · 학년 · 시험 이름, 시험 범위 과목마다 하나', () => {
  const o = decode(run(home()).code);
  assert.strictEqual(o.app, 'wb-brain-tg'); assert.strictEqual(o.level, 'mid'); assert.strictEqual(o.grade, 2);
  assert.strictEqual(o.title, '2학기 기말고사'); assert.strictEqual(o.made, '2026-12-02');
  assert.deepStrictEqual(o.subjects.map((s) => [s.name, s.kind]), [['과학', 'sci'], ['사회', 'soc']], '과제로만 받은 역사는 시험 범위가 아니라 뺌');
});
t('과목마다 시험일 · 단원 범위 · 푼 정도, 준비도와 약점은 비움', () => {
  const [sci, soc] = decode(run(home()).code).subjects;
  assert.strictEqual(sci.date, '2026-12-16'); assert.strictEqual(sci.scope, 'Ⅴ 전기, Ⅵ 자기');
  assert.strictEqual(sci.summary, '범위 문제지 1/2 풀이 · 정답률 80% · 남은 오답 1');
  assert.strictEqual(sci.ready, null); assert.strictEqual(sci.weak, ''); assert.strictEqual(sci.basis, '탐구브레인');
  assert.strictEqual(soc.summary, '범위 문제지 0/1 풀이');
});
t('할 일은 하나 — 오늘 화면 안내대로, 다 푼 뒤 할 것까지 이유에', () => {
  const s = decode(run(home()).code).subjects[0];
  assert.deepStrictEqual(s.tasks.map((x) => x.t), ['탐구브레인 오늘 화면 안내대로 공부하기']);
  assert.deepStrictEqual(s.tasks[0].ph, [0, 1, 2, 3, 4]); assert.ok(s.tasks[0].m >= 10 && s.tasks[0].m <= 60);
  assert.ok(s.tasks[0].why.includes('오답 탭') && s.tasks[0].why.includes('가리고 말해'));
});
t('고1 은 통합과학 · 통합사회 · 한국사로 보내 작전표 공통과목과 짝', () => {
  const H = home({ sheets: [sh('a', 'science', '고1', 'u'), sh('c', 'social', '고1', 'u'), sh('h', 'history', '고1', 'u'), sh('e', 'ethics', '고1', 'u')], examIds: ['a', 'c', 'h', 'e'], progress: { a: {}, c: {}, h: {}, e: {} } });
  const o = decode(run(H).code);
  assert.strictEqual(o.level, 'high'); assert.strictEqual(o.grade, 1);
  assert.deepStrictEqual(o.subjects.map((s) => [s.name, s.date]), [['통합과학', '2026-12-16'], ['통합사회', '2026-12-16'], ['한국사', '2026-12-16'], ['도덕', '']]);
});
t('고2 · 3 은 과목 이름이 학교마다 달라 시험일을 비움(작전표가 새 과목을 만들지 않게)', () => {
  const H = home({ sheets: [sh('a', 'science', '고2', 'u')], examIds: ['a'], progress: { a: {} } });
  const s = decode(run(H).code).subjects[0];
  assert.strictEqual(s.name, '과학'); assert.strictEqual(s.date, '');
});
t('학생 코드 · 문제지 제목 · 정답은 코드에 없음, 자신감 · 약점 키는 비움', () => {
  const H = home(); H.code = 'S123';
  const raw = Buffer.from(run(H).code.slice(8).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  assert.ok(!raw.includes('S123') && !raw.includes('비밀 제목') && !raw.includes('"student"'));
  const s = decode(run(H).code).subjects[0];
  assert.deepStrictEqual(s.focus, []); assert.strictEqual(s.conf, null); assert.deepStrictEqual(s.mats, {});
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
  assert.ok(card.includes('data-plan="1"') && !/<textarea|<input/.test(card));
});
t('오늘 탭에 카드가 있고 단추가 코드 만들기로, 다 풀었을 때 복습 안내', () => {
  assert.ok(/\+ plannerCardHtml\(\);/.test(body('render')));
  assert.ok(/\[data-plan\]/.test(js) && /if \(b\.dataset\.plan\) return showPlannerCode\(\);/.test(js));
  assert.ok(body('render').includes('시험 범위 문제지를 모두 풀었어요.</p><p class="muted small">남은 오답은 오답 탭에서'));
});

console.log('\n탐구브레인 작전표 연결 ' + passed + '개 통과');
