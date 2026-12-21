'use strict';
/* level-diff 의 시험 — 망 없이, 지난주에 실제로 났던 결함을 시료로 쓴다. */
import assert from 'node:assert';
import { levelDiff, countKo, countEn } from './level-diff.mjs';

let fail = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.error(`  X ${name}\n    ${e.message}`); }
};

const lv = (ko, en) => ({ paragraphs: [[ko]], ...(en ? { en: [en], enseg: [[en]] } : {}) });
const art = (o) => ({ id: 'T', levels: o });

console.log('level-diff');

t('「등」은 낱말 경계로 센다 — 등록·등재에 걸리지 않는다', () => {
  assert.equal(countKo('가전제품과 타이어 등 5대 품목', '등'), 1);
  assert.equal(countKo('국가생물종목록 등재 후 확정된다', '등'), 0);
  assert.equal(countKo('자격 취득과 기술자 배치, 사업 수행 등에 관한', '등'), 1);
  assert.equal(countKo('등록과 등재를 마쳤다', '등'), 0);
});

t('「약」은 숫자 앞에서만 센다 — 약수·조약에 걸리지 않는다', () => {
  assert.equal(countKo('약 1,000점의 소재가 구축', '약'), 1);
  assert.equal(countKo('조약을 맺고 약속했다', '약'), 0);
});

t('영어 대응어는 낱말 경계로 센다', () => {
  assert.equal(countEn('Most antibiotics target growing bacteria', 'most'), 1);
  assert.equal(countEn('The almost final version', 'most'), 0);
  assert.equal(countEn('such as home appliances', 'such as'), 1);
});

/* ── 지난주에 실제로 났던 결함 ── */

t('W51 결함 재현: 「대부분」이 L1 에만 없다 (L2~L4 에는 있다)', () => {
  const d = levelDiff(art({
    L1: lv('항생제는 활발히 자라는 세균을 잡도록 만들어졌다.'),
    L2: lv('대부분의 항생제는 활발히 증식하는 세균을 표적으로 한다.', 'Most antibiotics target growing bacteria.'),
    L3: lv('대부분의 항생제는 활발히 증식하는 세균을 표적으로 설계되어 있다.', 'Most antibiotics are designed to target growing bacteria.'),
    L4: lv('대부분의 항생제는 활발히 증식하는 세균을 표적으로 설계되어 있다.', 'Most antibiotics are designed to target growing bacteria.'),
  }));
  const hit = d.qualifier.find(q => q.word === '대부분');
  assert.ok(hit, '「대부분」이 어긋난 자리로 잡히지 않았다');
  assert.deepEqual(hit.miss, ['L1']);
  assert.deepEqual(hit.have, ['L2', 'L3', 'L4']);
});

t('W51 결함 재현: 「등」이 L1 에만 없다', () => {
  const d = levelDiff(art({
    L1: lv('아픈 사람이 생겼거나 병을 옮기는 것이 사는 비행기에 올라타서 살폈다.'),
    L2: lv('환자가 생기거나 매개체가 사는 경우 등에 탑승해서 한다.', 'in cases such as when a patient occurs'),
    L3: lv('의심환자·사망자가 발생하거나 매개체가 서식하는 경우 등에 탑승하여 실시한다.', 'in cases such as when a suspected patient occurs'),
    L4: lv('의심환자·사망자가 발생하거나 매개체가 서식하는 경우 등에 탑승하여 실시하고 있다.', 'in cases such as when a suspected patient occurs'),
  }));
  const hit = d.qualifier.find(q => q.word === '등');
  assert.ok(hit, '「등」이 잡히지 않았다');
  assert.deepEqual(hit.miss, ['L1']);
});

t('W51 결함 재현: 「포함」이 L4 한국어에서만 빠졌다', () => {
  const d = levelDiff(art({
    L2: lv('2027년 국고를 포함해 10년간 국고 10조 6천억 원을 넣는다.', 'including public money in 2027'),
    L3: lv('2027년 국고 4,562억 원을 포함하여 10년간 10조 6천억 원이다.', 'including 456.2 billion won in 2027'),
    L4: lv('재원은 10년간 국고 10조 6천억 원이며, 2027년 국고는 4,562억 원이다.', 'with 456.2 billion won of public money in 2027'),
  }));
  const hit = d.qualifier.find(q => q.word === '포함');
  assert.ok(hit, '「포함」이 잡히지 않았다');
  assert.deepEqual(hit.miss, ['L4']);
});

t('한 학년대에만 있는 한정어는 잡지 않는다 — 정보량 차이다', () => {
  const d = levelDiff(art({
    L1: lv('숲을 되살린다.'),
    L2: lv('숲을 되살린다.', 'A forest is restored.'),
    L3: lv('숲을 되살린다.', 'A forest is restored.'),
    L4: lv('열효율이 약 30퍼센트에 그친다는 평가가 있다.', 'thermal efficiency is estimated at about thirty percent'),
  }));
  assert.equal(d.qualifier.filter(q => q.word === '약').length, 0, '한 곳에만 있는 「약」을 잡았다');
});

t('모든 학년대에 있으면 잡지 않는다', () => {
  const d = levelDiff(art({
    L1: lv('약 5개 품목을 등에 올린다.'),
    L2: lv('약 5개 품목 등을 올린다.', 'about five items such as these'),
    L3: lv('약 5개 품목 등을 올린다.', 'about five items such as these'),
    L4: lv('약 5개 품목 등을 올린다.', 'about five items such as these'),
  }));
  assert.deepEqual(d.qualifier.map(q => q.word), []);
});

t('한국어에 한정어가 있는데 그 학년대 영어에 대응어가 없으면 잡는다', () => {
  const d = levelDiff(art({
    L2: lv('대부분의 항생제는 약 30퍼센트 등에 그칠 것으로 보인다.', 'Antibiotics stop there.'),
    L3: lv('대부분의 항생제는 약 30퍼센트 등에 그칠 것으로 보인다.', 'Most antibiotics are expected to stop at about 30 percent.'),
  }));
  const hit = d.english.find(e => e.level === 'L2');
  assert.ok(hit, 'L2 영어의 한정어 누락이 잡히지 않았다');
  assert.ok(hit.koHits.length >= 3, `한국어 한정어 ${hit.koHits.length}개만 셌다`);
});

t('L1 은 영어가 없으므로 영어 검사에서 뺀다', () => {
  const d = levelDiff(art({
    L1: lv('대부분의 항생제는 약 30퍼센트 등에 그친다.'),
    L2: lv('대부분의 항생제는 약 30퍼센트 등에 그친다.', 'Most antibiotics stop at about 30 percent such as this.'),
  }));
  assert.equal(d.english.filter(e => e.level === 'L1').length, 0);
});

t('숫자가 어떤 학년대에만 있으면 보고한다 (판정은 하지 않는다)', () => {
  const d = levelDiff(art({
    L1: lv('사람이 많이 모였다.'),
    L2: lv('24만 5천 명이 모였다.', '245,000 people'),
    L3: lv('24만 5천 명이 모였다.', '245,000 people'),
  }));
  assert.ok(d.number.some(x => x.value === '245' || x.value === '24'), `숫자 보고가 비었다: ${JSON.stringify(d.number)}`);
});

t('학년대가 둘뿐인 초안에도 멈추지 않는다', () => {
  const d = levelDiff(art({ L1: lv('가.'), L4: lv('나.', 'B.') }));
  assert.ok(d && Array.isArray(d.qualifier));
});

t('levels 가 없어도 멈추지 않는다', () => {
  const d = levelDiff({ id: 'X' });
  assert.deepEqual([d.qualifier.length, d.number.length, d.english.length], [0, 0, 0]);
});

console.log(fail ? `\nFAIL — ${fail}건` : '\nOK — level-diff');
if (fail) process.exit(1);

/* ── 줄 세우기 ── */
t('한 학년대에서만 빠진 것을 앞에 둔다', () => {
  const r = levelDiff(art({
    L1: lv('가전제품과 타이어 등 5대 품목이다.'),
    L2: lv('가전제품과 타이어 등 5대 품목이다.', 'five items such as these'),
    L3: lv('약 5대 품목이다.', 'about five items'),
    L4: lv('약 5대 품목 등이다.', 'about five items such as these'),
  }));
  assert.ok(r.qualifier.length >= 2, `지적이 ${r.qualifier.length}건뿐이다`);
  const lens = r.qualifier.map(q => q.miss.length);
  assert.deepEqual(lens, [...lens].sort((a, b) => a - b), `정렬이 안 됐다: ${JSON.stringify(lens)}`);
  assert.equal(r.qualifier[0].miss.length, 1);
});

t('빠진 곳이 L1 이라고 뒤로 밀지 않는다 (W51 의 실제 결함이 그 꼴이었다)', () => {
  const d = levelDiff(art({
    L1: lv('항생제는 세균을 잡는다.'),
    L2: lv('대부분의 항생제는 세균을 잡고 약 30퍼센트 등에 그친다.', 'Most antibiotics, about 30 percent such as this'),
    L3: lv('대부분의 항생제는 세균을 잡고 약 30퍼센트 등에 그친다.', 'Most antibiotics, about 30 percent such as this'),
    L4: lv('대부분의 항생제는 세균을 잡고 약 30퍼센트 등에 그친다.', 'Most antibiotics, about 30 percent such as this'),
  }));
  assert.ok(d.qualifier.every(q => q.miss.length === 1), '모두 한 곳에서만 빠져야 한다');
  assert.ok(d.qualifier.some(q => q.word === '대부분' && q.miss[0] === 'L1'), '「대부분」이 L1 누락으로 잡히지 않았다');
});

console.log(fail ? `\nFAIL — ${fail}건 (정렬 포함)` : 'OK — 정렬까지');
if (fail) process.exit(1);
