/* 폴더 → 팩 병합기 (node naesin-ko/extract/build-pack.test.mjs)
 *
 * 병합기가 지는 책임은 추출기가 못 하는 것들이다 — 자료 하나만 봐서는 알 수 없고
 * 여러 자료를 같이 봐야 하는 것. 그 셋을 여기서 건다:
 *   ① 같은 개념을 가리키는 빈칸 합치기 (학습량이 지면 수가 아니라 개념 수에 비례하게)
 *   ② 자료마다 다른 띄어쓰기를 정본 표기로 맞추기 (기호 앵커)
 *   ③ 팩 전역 유일 id
 * 실제 지면은 저장소에 못 들어오므로(CLAUDE.md 절대 규칙 1) 자체 창작 값으로 만든다. */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { basicFixture, puriFixture, ln, pg, sp } from './practice-fixtures.mjs';
import PC from '../pack-check.js';
import { mergeBlanks, reanchor, reanchorSetMark, workIdFor, resolveSets, buildPack, writePack } from './build-pack.mjs';

let passed = 0;
const t = (name, fn) => { fn(); passed += 1; console.log('  ✓ ' + name); };
const bl = (id, path, text, answers, slot) => ({ id, path, text, answers, slot: slot || 0, label: path.split('.')[1] || path });

t('같은 자리·같은 정답은 합친다 — 두 자료가 같은 칸을 뚫은 것이다', () => {
  const w = { blanks: [
    bl('w:bl-001', 'overview.갈래', '□□시, 서정시', ['자유']),
    bl('w:sum-001', 'overview.갈래', '□□시', ['자유']),
  ] };
  const r = mergeBlanks(w);
  assert.strictEqual(r.merged, 1);
  assert.strictEqual(w.blanks.length, 1);
  /* 이해완성 것이 대표가 된다 — 정본 문맥이 먼저 보여야 한다 */
  assert.strictEqual(w.blanks[0].id, 'w:bl-001');
  assert.strictEqual(w.blanks[0].mergedCount, 2);
});

t('자리가 달라도 같은 개념이면 합치고, 나머지 문맥은 회전 변이로 남긴다', () => {
  const w = { blanks: [
    bl('w:bl-001', 'strategy.p4', '전략 절에서 □□를 설명한다', ['구두']),
    bl('w:bl-002', 'overview.제재', '부모님의 □□', ['구두']),
    bl('w:bl-003', 'composition.2', '벗어두신 □□의 모습을 배로 형상화함', ['구두']),
  ] };
  const r = mergeBlanks(w);
  assert.strictEqual(r.merged, 2);
  assert.strictEqual(w.blanks.length, 1);
  const b = w.blanks[0];
  /* 대표는 정본에 가까운 것(개관 > 구성 > 전략) */
  assert.strictEqual(b.path, 'overview.제재');
  assert.strictEqual(b.alts.length, 2);
  const paths = b.alts.map((a) => a.path).sort();
  assert.deepStrictEqual(paths, ['composition.2', 'strategy.p4']);
});

t('한 글자 정답은 자리가 같을 때만 합친다 — 같은 글자라고 같은 개념이 아니다', () => {
  const w = { blanks: [
    bl('w:bl-001', 'strategy.p5', '□관념과 보조 관념', ['원']),
    bl('w:bl-002', 'strategy.p7', '고향의 □을 그린다', ['원']),
  ] };
  assert.strictEqual(mergeBlanks(w).merged, 0);
  assert.strictEqual(w.blanks.length, 2);
  /* 같은 자리면 합친다 */
  const w2 = { blanks: [
    bl('w:bl-001', 'strategy.p5', '□관념', ['원']),
    bl('w:sum-001', 'strategy.p5', '□관념과 보조 관념', ['원']),
  ] };
  assert.strictEqual(mergeBlanks(w2).merged, 1);
});

t('잘려 두 번 들어온 같은 문장은 변이가 아니다 — 긴 쪽만 남는다', () => {
  const w = { blanks: [
    bl('w:bl-001', 'overview.제재', '부모님의 □□', ['구두']),
    bl('w:bl-002', 'composition.2', '벗어두신 □□의', ['구두']),
    bl('w:bl-003', 'composition.2', '벗어두신 □□의 모습을 배로 형상화함', ['구두']),
  ] };
  mergeBlanks(w);
  const alts = w.blanks[0].alts;
  assert.strictEqual(alts.length, 1, JSON.stringify(alts));
  assert.ok(/형상화함/.test(alts[0].text), alts[0].text);
});

t('변이 문맥은 자기 슬롯을 달고 간다 — 안 그러면 엉뚱한 □에 입력칸이 뚫린다', () => {
  const w = { blanks: [
    bl('w:bl-001', 'overview.제재', '부모님의 □□', ['구두'], 0),
    bl('w:bl-002', 'strategy.p4', '□(보조)에 □□(원관념)를 비유', ['구두'], 1),
  ] };
  mergeBlanks(w);
  assert.strictEqual(w.blanks[0].alts[0].slot, 1);
});

t('변이는 회전 한 바퀴만큼만 남긴다 — 그 이상은 저장만 늘린다', () => {
  const many = [];
  for (let i = 0; i < 9; i++) many.push(bl('w:bl-' + i, 'strategy.p' + i, '문맥' + i + ' □□ 뒤', ['편견']));
  const w = { blanks: many };
  mergeBlanks(w);
  assert.strictEqual(w.blanks.length, 1);
  assert.strictEqual(w.blanks[0].alts.length, 3);
  assert.strictEqual(w.blanks[0].mergedCount, 9);
});

t('합쳐도 지면 순서는 지킨다 — 검수자가 지면 순서로 훑는다', () => {
  const w = { blanks: [
    bl('w:bl-001', 'overview.갈래', '□□시', ['자유']),
    bl('w:bl-002', 'overview.제재', '□□', ['구두']),
    bl('w:bl-003', 'strategy.p4', '□□ 어쩌고', ['자유']),
    bl('w:bl-004', 'text.stanza1', '□□가 어쩌고', ['바다']),
  ] };
  mergeBlanks(w);
  assert.deepStrictEqual(w.blanks.map((b) => b.id), ['w:bl-001', 'w:bl-002', 'w:bl-004']);
});

t('합칠 게 없으면 아무것도 안 건드린다', () => {
  const w = { blanks: [bl('w:bl-001', 'overview.갈래', '□□시', ['자유']), bl('w:bl-002', 'overview.제재', '□□', ['구두'])] };
  const r = mergeBlanks(w);
  assert.strictEqual(r.merged, 0);
  assert.strictEqual(w.blanks.length, 2);
  assert.strictEqual(w.blanks[0].alts, undefined);
});

t('기호 앵커는 정본 표기로 맞춘다 — 같은 시가 자료마다 다르게 조판돼 있다', () => {
  const w = { text: { stanzas: [{ no: 1, lines: ['닻을 내리고 쉬고 있다 우리 집 현관에서', '아빠 구두는 통통배'] }] } };
  /* 그대로 있으면 손대지 않는다 */
  assert.strictEqual(reanchor(w, '아빠 구두는 통통배'), '아빠 구두는 통통배');
  /* 띄어쓰기만 다르면 정본 표기를 돌려준다 */
  assert.strictEqual(reanchor(w, '있다우리 집 현관에서'), '있다 우리 집 현관에서');
  /* 본문에 아예 없으면 null — 조용히 지우지 않고 사람에게 넘기라는 뜻 */
  assert.strictEqual(reanchor(w, '없는 구절이다'), null);
  assert.strictEqual(reanchor(w, ''), null);
  /* 산문(문단)에서도 된다 */
  const prose = { text: { paragraphs: ['그는 천천히 걸어 나갔다.'] } };
  assert.strictEqual(reanchor(prose, '천천히걸어'), '천천히 걸어');
});

t('작품 id 는 머리말 좌표에서 기계적으로 나온다 — 한글은 팩 id 문자셋에 못 들어간다', () => {
  assert.strictEqual(workIdFor('1-1.(2)비린내라뇨!', 0), 'w-1-1-2');
  assert.strictEqual(workIdFor('2-3.(1)어떤 시', 5), 'w-2-3-1');
  assert.strictEqual(workIdFor('좌표 없는 제목', 4), 'w-05');
  assert.ok(/^[A-Za-z0-9-]+$/.test(workIdFor('1-1.(2)비린내라뇨!', 0)));
});


/* ── 지문 세트 살리기 ──
   추출기는 자기 파일만 본다. 폴더 전체를 보는 병합기만 할 수 있는 일을 여기서 건다. */
const res = (series, out) => [{ series, out }];
const pendSet = (setId, works, why) => ({ kind: 'set', setId, why: why || 'workId 를 못 찾은 작품이 있다', works });

t('제목은 있는데 이해완성이 없는 작품 — 정본 없는 작품으로 세우고 지문은 발췌로 담는다', () => {
  const works = [{ workId: 'w-1-1-1', title: '저녁 노을', hasCanon: true, text: { stanzas: [{ no: 1, lines: ['가'] }] } }];
  const results = res('danwon', { sets: [], review: {
    pending: [pendSet('s-01', [{ label: '(가)', title: '저녁 노을' }, { label: '(나)', title: '산버들 가리어', author: '홍랑' }])],
    candidates: [{ kind: 'setText', setId: 's-01', label: '(나)', title: '산버들 가리어', author: '홍랑',
      lines: ['첫 행', '둘째 행', '셋째 행'] }] } });
  const r = resolveSets(results, works);
  assert.strictEqual(r.added.length, 1);
  assert.strictEqual(r.added[0].title, '산버들 가리어');
  const stub = works.filter((w) => w.workId === r.added[0].workId)[0];
  assert.strictEqual(stub.hasCanon, false, '정본이 없다는 사실을 숨기면 안 된다');
  assert.deepStrictEqual(stub.blanks, []);
  /* 세트가 살아났고, 정본 없는 작품의 지문은 세트가 들고 있다 */
  const set = results[0].out.sets[0];
  assert.strictEqual(set.setId, 's-01');
  const ref = set.works.filter((w) => w.workId === stub.workId)[0];
  assert.strictEqual(ref.kind, 'excerpt', 'full 이면 정본에서 가져다 쓰는데 정본이 없어 화면이 빈다');
  assert.deepStrictEqual(ref.text.stanzas[0].lines, ['첫 행', '둘째 행', '셋째 행']);
  /* 정본이 있는 쪽은 그대로 full 이다 — 본문을 두 번 담지 않는다 */
  assert.strictEqual(set.works.filter((w) => w.workId === 'w-1-1-1')[0].kind, 'full');
  assert.strictEqual(results[0].out.review.pending.length, 0);
});

t('제목 없는 발췌는 그 자료의 발췌 작품이 하나뿐일 때만 귀속한다 — 아니면 추론하지 않는다', () => {
  const mk = (titles) => res('seosul', { sets: [], review: {
    pending: [
      pendSet('s-01', titles.map((t2, i) => ({ label: '', title: t2, kind: 'excerpt',
        text: { paragraphs: ['본문 ' + i] } }))),
      pendSet('s-02', [{ label: '', title: '', kind: 'excerpt', text: { paragraphs: ['제목 없는 발췌'] } }],
        '제목·작가가 지면에 인쇄돼 있지 않다'),
    ], candidates: [] } });

  /* 후보가 하나 → 귀속하고 검수 표시를 남긴다 */
  const one = mk(['축구공과 응원 봉']);
  const w1 = [];
  const r1 = resolveSets(one, w1);
  assert.strictEqual(r1.inferred.length, 1);
  assert.strictEqual(r1.inferred[0].title, '축구공과 응원 봉');
  assert.strictEqual(one[0].out.sets.length, 2, '제목 없는 세트도 살아나야 한다');

  /* 후보가 둘 → 추론하지 않고 그대로 검수로 */
  const two = mk(['축구공과 응원 봉', '다른 소설']);
  const w2 = [];
  const r2 = resolveSets(two, w2);
  assert.strictEqual(r2.inferred.length, 0, '후보가 여럿이면 찍지 않는다');
  assert.strictEqual(two[0].out.sets.length, 1);
  assert.ok(r2.stillPending.some((p) => p.setId === 's-02'));
});

t('본문이 없는 발췌는 못 살린다 — 지문 없는 지문 세트를 만드느니 검수로 넘긴다', () => {
  const results = res('danwon', { sets: [], review: {
    pending: [pendSet('s-01', [{ label: '(가)', title: '없는 작품', kind: 'excerpt' }])], candidates: [] } });
  const works = [];
  const r = resolveSets(results, works);
  assert.deepStrictEqual(results[0].out.sets, []);
  assert.ok(r.stillPending.some((p) => p.setId === 's-01'));
});

t('빈 배열만 있는 발췌는 제목·정본이 있어도 검수에 남긴다', () => {
  const work = { workId: 'w-lamp', title: '등불의 약속', hasCanon: true, text: { paragraphs: ['정본의 다른 본문.'] } };
  const results = res('puri', { sets: [], review: { pending: [
    pendSet('s-01', [{ title: work.title, kind: 'excerpt', text: { stanzas: [{ no: 1, lines: [' '] }] } }]),
  ] } });
  const r = resolveSets(results, [work]);
  assert.deepStrictEqual(results[0].out.sets, []);
  assert.strictEqual(r.stillPending[0].setId, 's-01');
});

t('문항의 지문을 확인하고 범위 중 빠진 기호나 비어 있는 발췌를 검수로 보낸다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ko-passage-'));
  try {
    const doc = puriFixture('concept2');
    const row = doc.pages[0].lines.find((l) => l.y === 100);
    row.spans[0].text = '㉠ 등불을 밝혔다.';
    row.spans[1].text = '㉢ 그 빛이 강에 비쳤다.';
    const first = doc.pages[0].lines.filter((l) => l.y === 220).map((l) => l.spans[0]);
    first[0].text = 'Q1. ㉠~㉢에 대한 설명은?';
    first[1].text = 'Q2. ㉣에 대한 설명은?㉣ 멀리서 불빛이 깜빡였다.';
    doc.pages[1].lines = doc.pages[1].lines.filter((l) => l.y !== 100);
    fs.writeFileSync(path.join(dir, 'puri.json'), JSON.stringify(doc));
    const result = buildPack(dir);
    assert.deepStrictEqual(result.errors, []);
    assert.deepStrictEqual(result.pack.items.map((i) => i.source.no), [2]);
    assert.strictEqual(result.pack.sets.length, 1);
    const missing = result.review.dropped.find((d) => d.no === 1);
    assert.strictEqual(missing.reason, 'missing-passage-mark');
    assert.deepStrictEqual(missing.missingMarks, ['㉡']);
    assert.ok(result.review.dropped.some((d) => d.no === 3 && d.reason === 'empty-passage' && d.item.choices.length === 4));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t('제목 생략 본문은 다른 파일의 본문과 유일하게 일치할 때만 잇는다', () => {
  const lines = ['창문을 열자 파란 종이배가 하늘로 날아갔다', '나는 그 배에 오늘의 약속을 하나씩 적었다'];
  const results = [{ series: 'danwon', out: { sets: [], review: {
    pending: [pendSet('s-01', [{ label: '(가)', title: '' }])],
    candidates: [{ kind: 'setText', setId: 's-01', label: '(가)', lines }] } } },
    { series: 'seosul', out: { review: { candidates: [{ kind: 'setText', title: '(가) 종이배 약속', body: lines }] } } }];
  const works = [];
  const r = resolveSets(results, works);
  assert.strictEqual(r.inferred[0].title, '종이배 약속');
  assert.strictEqual(results[0].out.sets[0].works[0].kind, 'excerpt');
  assert.deepStrictEqual(results[0].out.sets[0].works[0].text.stanzas[0].lines, lines);
  const ambiguous = structuredClone(results);
  ambiguous[0].out.sets = [];
  ambiguous[0].out.review.pending = [pendSet('s-01', [{ label: '(가)', title: '' }])];
  ambiguous[1].out.review.candidates.push({ kind: 'setText', title: '다른 제목', body: lines });
  assert.strictEqual(resolveSets(ambiguous, []).inferred.length, 0, '같은 본문에 제목이 둘이면 추측하면 안 된다');
});

t('문제지의 출처를 우선하고, 풀이 예제의 본문과 머리말이 같은 소단원일 때만 대조에 쓴다', () => {
  const lines = ['종이배를 띄우던 아이가 높이 떠오른 달을 내려다보았다', '조용해진 강물은 맑은 달빛을 싣고 멀리 흘러갔다'];
  const unmatched = ['산 너머 밝은 빛을 본 동생이 낯선 종소리에 귀를 기울였다', '기러기 떼가 새벽 하늘의 붉은 구름 속으로 날아갔다'];
  const results = [
    { series: 'danwon', out: { sets: [], review: {
      pending: [pendSet('s-01', [{ label: '', title: '' }]), pendSet('s-02', [{ label: '', title: '' }])],
      candidates: [{ kind: 'setText', setId: 's-01', lines }, { kind: 'setText', setId: 's-02', lines: unmatched }],
    } } },
    { series: 'danwon', out: { meta: { roundTitle: '비유와 운율 익히기(1회)' }, sets: [], review: {
      pending: [pendSet('s-03', [{ label: '', title: '' }])],
      candidates: [{ kind: 'setText', setId: 's-03', lines: unmatched }],
    } } },
    { series: 'seosul', out: { review: { candidates: [{ kind: 'setText', title: '강과 종이배', body: lines }] } } },
    { series: 'concept2', extractor: 'puri', out: { review: {
      candidates: [{ kind: 'setText', title: '비유와 운율 익히기', body: lines.concat(unmatched) }],
    } } },
  ];
  const result = resolveSets(results, [{ workId: 'w-known', title: '꼭대기 교실', hasCanon: true }]);
  assert.strictEqual(result.inferred[0].title, '강과 종이배');
  assert.strictEqual(result.inferred.find((s) => s.setId === 's-03').title, '비유와 운율 익히기');
  assert.deepStrictEqual(result.stillPending.map((p) => p.setId), ['s-02']);
});

t('시의 제목을 모른다고 유일한 소설에 붙이지 않는다', () => {
  const results = res('danwon', { sets: [], review: {
    pending: [pendSet('s-01', [{ title: '창작 소설', kind: 'excerpt', text: { paragraphs: ['소설 본문'] } }]),
      pendSet('s-02', [{ title: '', kind: 'full' }])],
    candidates: [{ kind: 'setText', setId: 's-02', lines: ['짧은 시의 행'] }] } });
  const r = resolveSets(results, []);
  assert.ok(r.stillPending.some((p) => p.setId === 's-02'));
});

t('빈칸이 없는 팩에는 소단원 머리말로 이해완성 개념을 살린다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ko-ihae-'));
  const addIhae = (name, heading, answerColor) => {
    const sp = (x, text, color = '#000000') => ({ x, text, size: 9.1, color, w: text.length * 8 });
    const doc = { pages: [
      { no: 1, width: 595, lines: [{ y: 40, spans: [sp(40, '[이해완성]')] },
        { y: 62, spans: [sp(40, '중2 국어 ' + heading)] }] },
      { no: 2, width: 595, lines: [{ y: 115, spans: [sp(40, '주제'), sp(120, '경청', answerColor)] }] },
      { no: 3, width: 595, lines: [{ y: 115, spans: [sp(40, '먼저 '), sp(78, '메모', answerColor),
        sp(94, '하고 의견을 나눈다.')] }] },
    ] };
    fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(doc));
  };
  try {
    addIhae('section', '1-1. 서로의 말을 듣기', '#ffffff');
    addIhae('no-answer', '1-2. 함께 말하기', '#000000');
    const result = buildPack(dir);
    assert.deepStrictEqual(result.errors, []);
    assert.deepStrictEqual(result.pack.works.map((w) => w.title), ['서로의 말을 듣기']);
    assert.deepStrictEqual(result.pack.works[0].blanks.map((b) => b.answers[0]), ['경청', '메모']);
    assert.strictEqual(result.review.recoveredIhae.length, 1);
    assert.deepStrictEqual(result.review.pending.map((p) => p.file), ['no-answer.json']);

    addIhae('work', '1-3.(1) 종이배', '#ffffff');
    const withNamedWork = buildPack(dir);
    assert.deepStrictEqual(withNamedWork.pack.works.map((w) => w.title), ['종이배']);
    assert.strictEqual(withNamedWork.pack.works[0].blanks.length, 2);
    assert.deepStrictEqual(withNamedWork.review.recoveredIhae, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t('소단원 복원 빈칸이 모두 격리돼도 기존 지문 전용 작품과 세트·문항은 남는다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ko-ihae-quarantine-'));
  const title = '별빛 우체통';
  const write = (file, pages) => fs.writeFileSync(path.join(dir, file + '.json'), JSON.stringify({ pages }));
  const addIhae = (answer) => write('ihae', [
    pg(1, [ln(40, sp(40, '[이해완성]')), ln(62, sp(40, '중2 국어 1-1. ' + title))]),
    pg(2, [ln(115, sp(40, '주제'), sp(120, answer, 9.1, '#ffffff'))]),
  ]);
  try {
    for (const count of [3, 4]) {
      const questions = Array.from({ length: count }, (_, i) => i + 1);
      write('danwon-' + count, [pg(1, [
        ln(45, sp(60, '[단원집중]')),
        ln(100, sp(60, '※ 다음 글을 읽고 물음에 답하시오.', 7.9)),
        ln(125, sp(150, title)), ln(145, sp(253, '윤여름')),
        ln(170, sp(70, '나는 빈 우체통에 밤하늘을 그려 넣었다.')),
        ...questions.flatMap((n) => {
          const y = 230 + (n - 1) * 130;
          return [ln(y, sp(60, n + '.', 13.7, '#191919')),
            ln(y + 6, sp(86, '윗글의 내용과 어울리는 것은?')),
            ...['① 지붕', '② 구름', '③ 우체통', '④ 골목', '⑤ 창문']
              .map((c, i) => ln(y + 25 + i * 16, sp(70, c)))];
        }),
      ]), pg(2, questions.flatMap((n) => [
        ln(80 + n * 70, sp(66, n + ') [정답] ③', 7.9)),
        ln(100 + n * 70, sp(66, '[해설] 우체통에 그림을 그렸다.', 7.9)),
      ]))]);
    }
    const { pack: baseline } = buildPack(dir);
    assert.deepStrictEqual(baseline.works.map((w) => [w.title, w.hasCanon]), [[title, false]]);
    assert.strictEqual(baseline.sets.length, 2);
    assert.strictEqual(baseline.items.length, 7);
    assert.ok(baseline.items.every((item) => baseline.sets.some((set) => set.setId === item.setId)));

    addIhae('상상');
    const { pack: recovered } = buildPack(dir);
    assert.strictEqual(recovered.works[0].hasCanon, true);
    assert.deepStrictEqual(recovered.works[0].blanks.map((blank) => blank.answers), [['상상']]);

    addIhae('\uE000');
    const { pack, review, errors } = buildPack(dir);
    assert.deepStrictEqual([pack.sets.length, pack.items.length], [2, 7]);
    assert.deepStrictEqual(pack.works, baseline.works);
    assert.deepStrictEqual(pack.sets, baseline.sets);
    assert.deepStrictEqual(pack.items, baseline.items);
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(PC.checkPack({ ...pack.meta, works: pack.works, sets: pack.sets, items: pack.items }).errors, []);
    assert.deepStrictEqual(review.quarantined.map(({ kind, reason, codes, entry }) =>
      [kind, reason, codes, entry.answers]), [['blank', 'private-use', ['U+E000'], ['\uE000']]]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t('여러 객관식 상품과 서술형 회차의 id를 가르고 미지원·손상 파일은 경고로 넘긴다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ko-multi-'));
  const sp = (x, text, size = 9.1, color = '#000000') => ({ x, text, size, color, w: Math.min(text.length * 8, 200) });
  const ln = (y, ...spans) => ({ y, spans });
  const pg = (no, lines) => ({ no, width: 595, height: 842, lines });
  const fixture = (series, essay) => ({ pages: [pg(1, [ln(45, sp(60, '[' + series + ']')),
    ln(100, sp(60, '※ 다음 글을 읽고 물음에 답하시오.', 7.9)),
    ln(125, sp(150, '별의 약속')), ln(145, sp(253, '윤여름')),
    ln(170, sp(70, '저녁 창가에서 별에게 편지를 쓴다')),
    ln(300, sp(60, '1.', 13.7, '#191919')), ln(306, sp(86, '이 글의 마음을 고르시오.')),
    ...(essay ? [] : ['① 빛', '② 창', '③ 별', '④ 길', '⑤ 밤'].map((text, n) => ln(340 + n * 20, sp(70, text))))]),
    pg(2, essay ? [ln(100, sp(66, '1)', 7.9)), ln(120, sp(66, '모범 답안', 7, '#3e88ab')),
      ln(140, sp(66, '별을 기다리는 마음이다.', 7.9))] : [ln(100, sp(66, '1) [정답] ③', 7.9)),
      ln(120, sp(66, '[해설] 창작 근거이다.', 7.9))])] });
  try {
    fs.writeFileSync(path.join(dir, '_meta.txt'), 'revision: 2022\nscope: unit7\n');
    const docs = [fixture('단원집중'), fixture('단원집중'), fixture('최다빈출 공략'), fixture('서술형 공략', true), fixture('서술형 공략', true)];
    docs.forEach((doc, i) => fs.writeFileSync(path.join(dir, 'file' + i + '.json'), JSON.stringify(doc)));
    const concept = { pages: [pg(1, [ln(45, sp(60, '중3 국어 1-1.별의 약속')),
      ln(90, sp(60, '이해 전략 핵심 내용을 파악하자!!')),
      ln(120, sp(40, '주제'), sp(120, '기다림', 9.1, '#ffffff'))])] };
    fs.writeFileSync(path.join(dir, 'concept.json'), JSON.stringify(concept));
    fs.writeFileSync(path.join(dir, 'unsupported.json'), JSON.stringify({ pages: [pg(1, [ln(45, sp(60, '[새로운워크북]'))])] }));
    fs.writeFileSync(path.join(dir, 'broken.json'), '{');
    fs.writeFileSync(path.join(dir, 'not-spans.json'), 'null');
    const result = buildPack(dir);
    assert.deepStrictEqual(result.errors, []);
    assert.strictEqual(result.review.skipped.length, 3);
    assert.ok(result.warns.some((w) => w.includes('앱에 아직 안 들어가는 자료 3개')));
    assert.strictEqual(result.pack.items.length, 3);
    const canon = result.pack.works.find((w) => w.title === '별의 약속');
    assert.strictEqual(canon.hasCanon, true);
    assert.ok(canon.blanks.length);
    assert.ok(canon.text.stanzas[0].lines.length, '전문이 없는 개념 자료의 읽기 화면을 비워 두면 안 된다');
    assert.strictEqual(canon.textSource.kind, 'excerpt');
    assert.strictEqual(result.review.reconstructedTexts.length, 1);

    assert.ok(result.pack.items.some((i) => i.source.series === '최다빈출 공략'));
    const draftItems = result.review.pending.filter((p) => p.kind === 'item').map((p) => p.item);
    assert.strictEqual(draftItems.length, 2);
    const ids = result.pack.items.concat(draftItems).map((i) => i.id);
    assert.strictEqual(new Set(ids).size, 5);
    assert.ok(ids.every((id) => id.includes('-unit7-f')));
    assert.strictEqual(new Set(result.pack.sets.map((set) => set.setId)).size, result.pack.sets.length);
    assert.ok(result.pack.items.every((i) => result.pack.sets.some((set) => set.setId === i.setId)));
    assert.ok(!('pending' in result.pack) && !('skipped' in result.pack));
    const conceptCli = spawnSync(process.execPath, ['naesin-ko/extract/build-ihae.mjs', path.join(dir, 'concept.json')], { encoding: 'utf8' });
    assert.strictEqual(conceptCli.status, 0, conceptCli.stderr);
    assert.strictEqual(JSON.parse(conceptCli.stdout).work.title, '별의 약속');
    const mcCli = spawnSync(process.execPath, ['naesin-ko/extract/build-danwon.mjs', path.join(dir, 'file2.json')], { encoding: 'utf8' });
    assert.strictEqual(mcCli.status, 0, mcCli.stderr);
    assert.strictEqual(JSON.parse(mcCli.stdout).items[0].source.series, '최다빈출 공략');

  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t('반복 문맥의 초과 slot과 미확인 글자는 조립 때 검수로 옮긴다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ko-review-'));
  const sp = (x, text, color = '#000000') => ({ x, text, size: 9.1, color, w: text.length * 8 });
  const ln = (y, ...spans) => ({ y, spans });
  try {
    const maskedRow = (y, left, right) => ln(y, sp(40, '주제'), sp(120, left, '#ffffff'),
      sp(150, ','), sp(170, right, '#ffffff'));
    const page = (no, lines) => ({ no, width: 595, height: 842, lines });
    const pages = [page(1, [
      ln(45, sp(60, '중3 국어 1-1.새벽의 정원')),
      ln(90, sp(60, '이해 전략 핵심 내용을 파악하자!!')),
      ln(120, sp(40, '주제'), sp(120, '들판의 '), sp(195, '평화', '#ffffff')),
    ]), page(2, [
      maskedRow(120, '새잎', '바람'), maskedRow(150, '돌담', '노을'),
      ln(180, sp(40, '제재'), sp(120, '어느 별을 \uE000 살핀다'), sp(280, '샛별', '#ffffff')),
    ])];
    fs.writeFileSync(path.join(dir, 'concept.json'), JSON.stringify({ pages }));
    const { pack, review } = buildPack(dir);
    const moved = review.quarantined;
    assert.deepStrictEqual(moved.filter((x) => x.reason === 'blank-slot').map((x) => x.id),
      ['w-01:bl-005', 'w-01:bl-006']);
    assert.ok(moved.some((x) => x.reason === 'private-use' && x.codes.includes('U+E000')));
    assert.ok(pack.works[0].blanks.length > 0);
    assert.doesNotMatch(JSON.stringify(pack), /\p{Co}/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('재실행에서 빠진 JSON은 팩에서 빼되 검수 쪽에 보존한다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ko-rerun-'));
  try {
    writePack(dir, { meta: { packId: 'fixture' }, works: [{ workId: 'w-old', _workKey: '임시', title: '옛 작품' }],
      sets: [{ setId: 's-old' }], items: [{ id: 'q-old' }] }, {});
    writePack(dir, { meta: { packId: 'fixture' }, works: [{ workId: 'w-new', _workKey: '임시', title: '새 작품' }], sets: [], items: [] }, {});
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'pack/works')), ['w-new.json']);
    assert.ok(!fs.existsSync(path.join(dir, 'pack/items.json')));
    assert.ok(!fs.existsSync(path.join(dir, 'pack/sets.json')));
    assert.ok(!('_workKey' in JSON.parse(fs.readFileSync(path.join(dir, 'pack/works/w-new.json'))).work));
    const review = JSON.parse(fs.readFileSync(path.join(dir, 'review/review.json')));
    assert.strictEqual(review.previousFiles.length, 3);
    review.previousFiles.forEach((f) => assert.ok(fs.existsSync(path.join(dir, 'review', f))));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t('세트 기호는 실제 발췌에 유일하게 있는 구절의 작품에 연결한다', () => {
  const byId = { a: { text: { paragraphs: ['공통 구절과 정본 A'] } }, b: { text: { paragraphs: ['다른 정본 B'] } } };
  const set = { works: [{ workId: 'a', kind: 'full' },
    { workId: 'b', kind: 'excerpt', text: { paragraphs: ['새로운 발췌 구절과 공통 구절'] } }] };
  const fixed = reanchorSetMark(set, byId, { symbol: '㉠', workId: '', anchorText: '새로운발췌 구절' });
  assert.strictEqual(fixed.workId, 'b');
  assert.strictEqual(fixed.anchorText, '새로운 발췌 구절');
  assert.strictEqual(reanchorSetMark(set, byId, { symbol: '㉠', anchorText: '공통 구절' }), null);
  assert.strictEqual(reanchorSetMark(set, byId, { symbol: '㉠', workId: 'a', anchorText: '새로운 발췌 구절' }), null);
});

t('새 네 상품을 폴더에서 자동 판별하고 기존 mc5·ox 계약으로 합친다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ko-practice-'));
  try {
    const docs = [basicFixture('실력완성'), basicFixture('대표유형'), puriFixture('solution'), puriFixture('concept2')];
    docs.forEach((doc, i) => fs.writeFileSync(path.join(dir, 'fixture' + i + '.json'), JSON.stringify(doc)));
    fs.writeFileSync(path.join(dir, '_meta.txt'), 'revision: 2022\n');
    const result = buildPack(dir);
    assert.deepStrictEqual(result.errors, []);
    assert.deepStrictEqual(result.review.skipped, []);
    assert.deepStrictEqual(result.review.dropped, []);
    assert.strictEqual(result.pack.items.length, 16);
    assert.strictEqual(result.review.pending.filter((p) => p.kind === 'item').length, 2);
    assert.strictEqual(new Set(result.pack.items.map((i) => i.id)).size, result.pack.items.length);
    assert.strictEqual(new Set(result.pack.sets.map((s) => s.setId)).size, result.pack.sets.length);
    assert.deepStrictEqual(new Set(result.pack.items.map((i) => i.source.series)),
      new Set(['실력완성', '대표유형', '풀이완성', '개념완성 step2.풀이전략']));
    assert.deepStrictEqual(PC.checkPack({ ...result.pack.meta, works: result.pack.works, sets: result.pack.sets, items: result.pack.items }).errors, []);
    assert.ok(!('files' in result.pack) && !('candidates' in result.pack));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t('보조 상품 파일 하나의 경계 실패는 경고로 내리고 문항 전용 팩(정본 0)도 통과시킨다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ko-qonly-'));
  const sp = (x, text, size = 9.1, color = '#000000') => ({ x, text, size, color, w: Math.min(text.length * 8, 200) });
  const ln = (y, ...spans) => ({ y, spans });
  const pg = (no, lines) => ({ no, width: 595, height: 842, lines });
  try {
    fs.writeFileSync(path.join(dir, '_meta.txt'), 'revision: 2015\n');
    /* 정본(이해완성) 없이 단독 문항과 무제 지문 세트가 있는 단원집중 자료 */
    const danwon = { pages: [
      pg(1, [
        ln(45, sp(60, '[단원집중]')),
        ln(65, sp(60, '중3 | 국어', 11, '#ffffff'), sp(290, '2-1.음운의 체계와 특성(1회)', 10.5)),
        ln(100, sp(60, '1.', 13.7, '#191919')),
        ln(106, sp(86, '음운에 대한 설명으로 가장 적절한 것은?')),
        ...['① 뜻 구별', '② 문장 성분', '③ 문단 중심', '④ 담화 맥락', '⑤ 매체 자료'].map((c, n) => ln(130 + n * 18, sp(70, c))),
        ln(240, sp(60, '※ 다음을 읽고 물음에 답하시오.', 7.9)),
        ln(265, sp(70, '국어의 자음은 소리 나는 위치와 방법에 따라 나뉜다.')),
        ln(310, sp(60, '2.', 13.7, '#191919')),
        ln(316, sp(86, '윗글의 내용과 일치하는 것은?')),
        ...['① 모음 설명', '② 자음 분류', '③ 문장 짜임', '④ 높임 표현', '⑤ 시간 표현'].map((c, n) => ln(340 + n * 18, sp(70, c))),
      ]),
      pg(2, [
        ln(100, sp(66, '1) [정답] ①', 7.9)),
        ln(120, sp(66, '[해설] 음운은 뜻을 구별해 주는 소리의 가장 작은 단위이다.', 7.9)),
        ln(160, sp(66, '2) [정답] ②', 7.9)),
        ln(180, sp(66, '[해설] 자음의 분류 기준을 설명하고 있다.', 7.9)),
      ]),
    ] };
    /* 학생/교사 경계를 확정할 수 없는 깨진 보조 상품(실력완성) 1개 */
    const brokenSkill = basicFixture('실력완성');
    brokenSkill.pages = brokenSkill.pages.slice(0, 1);
    brokenSkill.pages[0].lines = brokenSkill.pages[0].lines.filter((l) => !l.spans.some((s) => s.text === '1.'));
    fs.writeFileSync(path.join(dir, 'danwon.json'), JSON.stringify(danwon));
    fs.writeFileSync(path.join(dir, 'broken-skill.json'), JSON.stringify(brokenSkill));

    const result = buildPack(dir);
    assert.deepStrictEqual(result.errors, []);
    assert.strictEqual(result.pack.items.length, 2);
    assert.strictEqual(result.pack.sets.length, 1);
    assert.ok(result.pack.works.every((w) => !w.hasCanon));
    assert.ok(result.review.skipped.some((s) => s.file === 'broken-skill.json'));
    assert.ok(result.warns.some((w) => w.includes('broken-skill.json') && w.includes('추출 중 오류(건너뜀)')));
    assert.ok(result.warns.some((w) => w.includes('문항 전용 팩')));
    const checked = PC.checkPack({ ...result.pack.meta, works: result.pack.works, sets: result.pack.sets, items: result.pack.items });
    assert.deepStrictEqual(checked.errors, []);

    danwon.pages[0].lines.find((l) => l.y === 265).spans[0].text += ' \u{F0000}';
    fs.writeFileSync(path.join(dir, 'danwon.json'), JSON.stringify(danwon));
    const damaged = buildPack(dir);
    assert.strictEqual(damaged.pack.items.length, 1, '지문과 무관한 단독 문항은 남는다');
    assert.strictEqual(damaged.pack.sets.length, 0);
    assert.ok(damaged.review.quarantined.some((r) => r.kind === 'set' && r.codes.includes('U+F0000')));
    assert.ok(damaged.review.quarantined.some((r) => r.kind === 'item' && r.reason === 'quarantined-set'));
    assert.doesNotMatch(JSON.stringify(damaged.pack), /\p{Co}/u);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t('모의고사는 지면의 중간·기말과 회차로 문항을 나누고 그림 지문을 검수로 보낸다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mock-test-'));
  const make = (exam, image) => {
    const cover = pg(1, [
      ln(48, sp(190, '가상출판(김새봄) 1회', 9)),
      ln(67, sp(195, '3-1.창작 범위', 8.5)), ln(83, sp(75, '중2 국어', 11)),
      ln(112, sp(60, '※ 다음 글을 읽고 물음에 답하시오.', 9)),
      ln(150, sp(72, '도서관 앞의 작은 등불을 켰다.', 9)),
      ln(220, sp(60, '1.', 13.8, '#191919')), ln(228, sp(86, '윗글의 장소로 알맞은 것은?', 9)),
      ...['책방', '도서관', '운동장', '공원', '나루'].map((choice, i) =>
        ln(250 + i * 20, sp(72, '①②③④⑤'[i] + ' ' + choice, 9))),
    ]);
    if (image) cover.images = [{ x: 78, y: 163, w: 150, h: 50, digest: 'synthetic' }];
    return { file: '상품명 없는 자료.pdf', pages: [cover, pg(2, [
      ln(44, sp(402, `2026년 2학기 ${exam}고사 대비`, 9)),
      ln(112, sp(63, '1)[정답] ②', 9)), ln(130, sp(67, '[해설] 장소를 첫 문장에서 확인한다.', 9)),
    ])] };
  };
  try {
    fs.writeFileSync(path.join(dir, '가.json'), JSON.stringify(make('중간', false)));
    fs.writeFileSync(path.join(dir, '나.json'), JSON.stringify(make('기말', true)));
    fs.writeFileSync(path.join(dir, '다.json'), JSON.stringify(make('기말', false)).replace('1회', '2회'));
    const packId = '2022-demo-m2-2-MOCK';
    const out = path.join(dir, 'build');
    const result = spawnSync(process.execPath, [new URL('./build-pack.mjs', import.meta.url).pathname,
      '--id', packId, dir, '--out', out], { encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    const meta = JSON.parse(fs.readFileSync(path.join(out, 'pack/meta.json')));
    assert.strictEqual(meta.packId, packId);
    assert.strictEqual(meta.publisher, '가상출판(김새봄)');
    assert.strictEqual(meta.revision, '2022');
    assert.strictEqual(meta.unit, '시험 대비 모의고사');
    const { items } = JSON.parse(fs.readFileSync(path.join(out, 'pack/items.json')));
    assert.deepStrictEqual(items.map((it) => [it.id, it.answer]), [['dj-mid-r01-001', 2], ['dj-final-r02-001', 2]]);
    assert.ok(items.every((it) => it.setId));
    const { pending } = JSON.parse(fs.readFileSync(path.join(out, 'review/review.json')));
    assert.ok(pending.some((p) => p.reason === 'image-required' && p.item.id === 'dj-final-r01-001'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t('문법은 지면 머리말·색·그림 번호로 읽고 자료가 빠진 문항과 복수 정답은 검수로 보낸다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-grammar-test-'));
  const numberImage = (no, x, y) => ({ x, y, w: 8.4, h: 8.4, digest: '창작 번호 ' + no });
  const make = (label, color) => {
    const cover = pg(1, [
      ln(93, sp(57, '1.', 13.7, color)), ln(98, sp(82, '다음 문장의 서술어는?')),
      ln(116, sp(75, '노란 별이 천천히 뜬다.', 8.4)),
      ln(301, sp(60, '※ 다음 글을 읽고 물음에 답하시오.')),
      ln(320, sp(68, '작은 배가 강을 건넜다.')),
      ln(340, sp(57, '2.', 13.7, color)), ln(345, sp(82, '윗글에 쓰인 조사를 고르면?')),
      ln(600, sp(57, '3.', 13.7, color)), ln(605, sp(82, '그림에 맞는 설명은?')),
    ]);
    cover.images = [{ x: 80, y: 620, w: 60, h: 40, digest: '창작 그림' }];
    const words = ['별', '노란', '천천히', '뜬다', '노란 별이'];
    [130, 365, 680].forEach((top) => words.forEach((word, i) => {
      const y = top + i * 15;
      cover.lines.push(ln(y, sp(81, word)));
      cover.images.push(numberImage(i + 1, 68, y + 3));
    }));
    const key1 = pg(2, [
      ln(40, sp(405, `[${label}] 창작 문장`, 7.9)),
      ln(115, sp(67, '1)', 9.1, '#000000', 10), sp(79, '[정답]')),
      ln(130, sp(67, '[해설] 움직임을 나타내는 말이다.')),
      ln(758, sp(67, '2)')),
    ]);
    key1.images = [numberImage(4, 112, 118)];
    const key2 = pg(3, [
      ln(66, sp(67, '[정답]'), sp(105, ',', 9.1, '#000000', 2)),
      ln(80, sp(67, '[해설] 조사는 두 개가 쓰였다.')),
      ln(102, sp(67, '3)')), ln(118, sp(67, '[정답]')),
      ln(133, sp(67, '[해설] 그림과 일치한다.')),
    ]);
    key2.images = [numberImage(1, 96, 69), numberImage(2, 109, 69), numberImage(3, 97, 121)];
    return { pages: [cover, key1, key2] };
  };
  try {
    fs.writeFileSync(path.join(dir, '가.json'), JSON.stringify(make('기본문제', '#7ed87a')));
    fs.writeFileSync(path.join(dir, '나.json'), JSON.stringify(make('발전문제', '#8e75d0')));
    fs.writeFileSync(path.join(dir, '다.json'), JSON.stringify({ pages: [pg(1, [
      ln(40, sp(405, '[개념노트] 창작 문장', 7.9)),
      ln(100, sp(70, '01', 13, '#ffffff')),
    ])] }));
    const { pack, review, errors } = buildPack(dir, { packId: 'gram-1-1' });
    assert.deepStrictEqual(errors, []);
    assert.deepStrictEqual(pack.items.map((i) => i.answer), [4, 4]);
    assert.strictEqual(new Set(pack.items.map((i) => i.id)).size, 2);
    assert.ok(pack.items.every((i) => i.bogi.text === '노란 별이 천천히 뜬다.' && i.choices[3].text === '뜬다'));
    assert.strictEqual(pack.sets.length, 2);
    assert.ok(pack.works.every((w) => w.kind === 'grammar' && !w.hasCanon && !w.blanks.length));
    assert.strictEqual(review.skipped[0].series, 'grammarNote');
    assert.deepStrictEqual(review.pending.map((r) => r.reason),
      ['multi-answer', 'image-required', 'multi-answer', 'image-required']);
    assert.deepStrictEqual(PC.checkPack({ ...pack.meta, works: pack.works, sets: pack.sets, items: pack.items }).errors, []);
    for (const name of ['가.json', '나.json']) {
      const file = path.join(dir, name);
      const corrupted = fs.readFileSync(file, 'utf8').replace('작은 배가 강을 건넜다.', '\uE000');
      fs.writeFileSync(file, corrupted);
    }
    const cleaned = buildPack(dir, { packId: 'gram-1-1' }).pack;
    assert.strictEqual(cleaned.items.length, 2);
    assert.deepStrictEqual(cleaned.works, []);
    assert.deepStrictEqual(cleaned.sets, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log(`\nOK — ${passed}개 통과. 병합기는 자료 하나만 봐서는 못 하는 것을 한다.`);
