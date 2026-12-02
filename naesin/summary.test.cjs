'use strict';
/* node naesin/summary.test.cjs — 내용정리 읽기 순수 로직. 예시는 전부 직접 지은 글이다. */
const S = require('./summary.js');
const sample = require('./pack-sample.json');
let fail = 0;
const t = (name, fn) => { try { fn(); } catch (e) { fail++; console.error('✗ ' + name + '\n   ' + e.message); } };
const eq = (a, b, m) => { const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error((m ? m + ' — ' : '') + 'got ' + x + ' want ' + y); };
const ok = (c, m) => { if (!c) throw new Error(m || 'false'); };

const mini = () => ({ version: 1, title: 'Lesson 0 내용정리', sections: [
  { id: 's1', title: '의사소통 기능', blocks: [
    { t: 'h', level: 2, text: '관심 표현하기' },
    { t: 'p', parts: [{ s: 'I am ' }, { blank: 'interested in' }, { s: ' drawing.' }] },
    { t: 'list', items: [[{ s: 'Topic', b: true }], [{ u: 'underlined' }]] }
  ] },
  { id: 's2', title: '문법', blocks: [
    { t: 'table', head: 1, rows: [[[{ s: '형태' }], [{ s: '뜻' }]], [[{ blank: 'to부정사' }], []]] },
    { t: 'qa', q: [{ s: '빈칸에 알맞은 말은?' }], a: [{ s: 'because' }] }
  ] }
] });

t('check — 맞는 모양은 통과, 체험 교재 summary 도 통과', () => {
  eq(S.check(mini()), []);
  ok(sample.summary, '체험 교재에 summary 가 있어야 함');
  eq(S.check(sample.summary), []);
  const c = S.counts(sample.summary);
  ok(c.sections >= 2 && c.blanks >= 1 && c.tables >= 1 && c.qa >= 1, 'SPEC: 2절 · 빈칸 · 표 · qa 하나씩 ' + JSON.stringify(c));
});

t('check — 어긋난 모양은 자리를 짚는다', () => {
  eq(S.check(null), ['summary 가 객체가 아님']);
  eq(S.check({ version: 1, sections: [] }), ['sections 가 비었음']);
  const bad = mini();
  bad.sections[0].blocks.push({ t: 'img' });
  bad.sections[0].blocks[1].parts.push({ s: 'x', blank: 'y' });
  bad.sections[1].title = 'Answer Key';
  bad.sections[1].id = 's1';
  bad.sections[1].blocks[0].head = 2;
  const out = S.check(bad).join('\n');
  for (const want of ['모르는 블록 img', 'parts[3]: s · blank · u 중 하나만', 'id 겹침 s1', '정답 모음 쪽은 넣지 않음', 'head 는 0 또는 1'])
    ok(out.includes(want), want + ' 없음:\n' + out);
  const empty = mini(); empty.sections[0].blocks = [];
  ok(S.check(empty).join().includes('블록 없음'));
  const sp = mini(); sp.sections[0].blocks[1].parts.push({ s: ' ' }, { s: '\n' });
  eq(S.check(sp), [], '공백 · 줄바꿈 글 조각은 허용');
  const eb = mini(); eb.sections[0].blocks[1].parts.push({ blank: ' ' }, { s: '' });
  eq(S.check(eb).length, 2, '빈 정답 · 빈 문자열은 막음');
  const ep = mini(); ep.sections[0].blocks[1].parts = [];
  ok(S.check(ep).join().includes('조각 없음'));
  ok(!S.usable(bad) && S.usable(mini()));
});

t('HTML — 모든 글을 이스케이프하고, 빈칸은 버튼으로 가린다', () => {
  const x = mini();
  x.sections[0].title = '<script>alert(1)</script>';
  x.sections[0].blocks[1].parts = [{ s: '<img src=x onerror=1>' }, { blank: '"a" & <b>' }];
  const h = S.sectionHtml(x, 0);
  ok(!h.includes('<script>') && !h.includes('<img'), h);
  ok(h.includes('&lt;script&gt;') && h.includes('data-a="&quot;a&quot; &amp; &lt;b&gt;"'), h);
  ok(!/>[^<]*&quot;a&quot;[^<]*</.test(h.replace(/data-a="[^"]*"/g, '')), '정답이 화면 글로 새어 나가면 안 됨');
  ok(S.tocHtml(x).includes('&lt;script&gt;'));
});

t('HTML — 표는 table(머리 th), qa 는 정답을 숨겨 둔다, 밑줄 · 굵게', () => {
  const h1 = S.sectionHtml(mini(), 0), h2 = S.sectionHtml(mini(), 1);
  ok(h1.includes('<h3 class="sh2">관심 표현하기</h3>'));
  ok(h1.includes('<b>Topic</b>') && h1.includes('<u>underlined</u>'));
  ok(h1.includes('class="sb" data-a="interested in"'));
  ok(h2.includes('<table><tr><th>형태</th><th>뜻</th></tr><tr><td><button'), h2);
  ok(h2.includes('<td></td>'), '빈 칸은 빈 td');
  ok(/<p class="sqaa" hidden><b>정답<\/b> because<\/p>/.test(h2), h2);
  eq(S.sectionHtml(mini(), 9), '');
  eq(S.counts(mini()), { sections: 2, blanks: 2, qa: 1, tables: 1 });
});

t('check — 블록 종류가 문자열이 아니거나 상속 키여도 던지지 않고 오류를 돌려준다, 입구는 숨김', () => {
  const mk = (t) => JSON.parse(JSON.stringify({ version: 1, sections: [{ id: 's1', title: 'a', blocks: [{ t }] }] }));
  for (const t of [{ toString: 1 }, { valueOf: 1, toString: 1 }, {}, [], 5, null, 'constructor', '__proto__', 'toString']) {
    const x = mk(t);
    let out;
    try { out = S.check(x); } catch (e) { throw new Error(JSON.stringify(t) + ' 에서 던짐: ' + e.message); }
    ok(Array.isArray(out) && out.length === 1 && out[0].includes('모르는 블록'), JSON.stringify(t) + ' → ' + JSON.stringify(out));
    ok(!S.usable(x), JSON.stringify(t) + ' 은 usable 이 거짓이어야 함(입구 숨김)');
  }
  const dup = mini(); dup.sections[0].id = 'constructor'; dup.sections[1].id = '__proto__';
  eq(S.check(dup), [], '절 id 가 상속 키 이름이어도 겹침으로 보지 않음');
  const odd = mini(); odd.sections[0].title = { toString: 1 }; odd.sections[1].blocks[0].rows = [[[{ s: { toString: 1 } }]]];
  ok(S.check(odd).length === 2, '제목 · 조각이 객체여도 던지지 않음 ' + JSON.stringify(S.check(odd)));
});

if (fail) { console.error(fail + '개 실패'); process.exit(1); }
console.log('summary.test 통과');
