'use strict';
/* 학년대 사이에서 어긋나는 자리를 찾는다 — 운영 점검 도구 (앱 코드 아님)
 *
 *   node reading/level-diff.mjs <초안.json|지문 id ...>
 *   node reading/level-diff.mjs --all            저장소의 모든 지문
 *
 * 왜 만들었나.
 *   2026-12-14(W51)에 검수가 지적한 30건 가운데 열에 넷이 **한 학년대에서만 빠진
 *   한정어**였다. 「대부분의」가 L2·L3·L4 에는 있고 L1 에만 없었고, 대상 한정 「녹농균」이
 *   L3·L4 에만, 「등」이 L2~L4 에만, 「(의심)」이 L3·L4 에만, 「포함하여」가 영어에만 있었다.
 *   하나하나는 작지만 빠지면 단정이 되고, **한 편 안에서 학년대를 가로질러 비교할 때만
 *   눈에 띈다** — 한 학년대만 읽으면 멀쩡해 보인다.
 *
 * 이 도구는 판정하지 않는다. 「여기가 서로 다르다」만 적어 사람(또는 검수 에이전트)이
 * 보게 한다. 학년대마다 정보량이 다른 것은 정상이기 때문이다 — L1 이 L4 의 수치를 다
 * 담지 않는 것은 결함이 아니다. 그래서 종료 코드는 늘 0 이고, --strict 를 주면 1 이 된다.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* 지우면 단정이 되는 말들. 「등」·「가운데」처럼 짧은 것은 토막말에도 걸리므로
   앞뒤를 보고 센다(아래 countKo). */
export const QUALIFIERS = [
  '대부분', '약', '이상', '이하', '미만', '최대', '최소', '가까이', '남짓',
  '잠정', '추정', '예정', '계획', '기대', '전망', '방침',
  '등', '가운데', '일부', '한하여', '한정', '포함', '제외', '기준',
  '수 있', '것으로 보', '알려졌', '밝혀졌', '꼽힌',
];

/* 영어 쪽 대응어 — 한국어 한정어가 살아 있는지 영어에서 따로 센다. */
export const EN_QUALIFIERS = [
  'most', 'about', 'approximately', 'around', 'at least', 'at most', 'up to',
  'more than', 'less than', 'under', 'over', 'nearly', 'some',
  'provisional', 'estimated', 'expected', 'planned', 'is to ', 'are to ',
  'such as', 'including', 'except', 'only', 'may ', 'can ', 'is said', 'is thought',
];

/* 「등」 같은 한 글자 말은 앞뒤를 모두 봐야 한다.
   앞: 띄어쓰기나 글머리 — 「불평등이」의 등을 세지 않기 위해서다.
   뒤: 조사·구두점·띄어쓰기 — 「등록」·「등재」의 등을 세지 않기 위해서다.
   둘 중 하나만 보면 「목록 등재」(앞만 보면 걸린다)나 「수행 등에」(뒤만 보면 놓친다)에서 틀린다. */
const BOUNDARY = {
  '등': /(?<=^|[\s(「『])등(?=[\s,.·)」』]|[에을를의과와이은는도만로으]|$)/g,
  '약': /(?<![가-힣])약\s*[0-9]/g,
};

export function countKo(text, word) {
  const re = BOUNDARY[word];
  if (re) return (text.match(new RegExp(re.source, 'g')) || []).length;
  return text.split(word).length - 1;
}

export function countEn(text, word) {
  const t = text.toLowerCase();
  const w = word.toLowerCase();
  if (/\s$/.test(w)) return t.split(w).length - 1;
  const re = new RegExp(`(?<![a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z])`, 'g');
  return (t.match(re) || []).length;
}

const LEVELS = ['L1', 'L2', 'L3', 'L4'];

/* 지문 하나를 보고 어긋나는 자리를 모은다. */
export function levelDiff(a) {
  const ko = {}, en = {};
  for (const lv of LEVELS) {
    const b = a.levels && a.levels[lv];
    if (!b) continue;
    ko[lv] = (b.paragraphs || []).map(p => (Array.isArray(p) ? p.join('') : p)).join(' ');
    if (b.en) en[lv] = (b.en || []).join(' ');
  }
  const has = Object.keys(ko);
  const out = { qualifier: [], number: [], english: [] };

  /* 1. 한정어가 어떤 학년대에는 있고 어떤 학년대에는 없다 */
  for (const w of QUALIFIERS) {
    const n = {};
    for (const lv of has) n[lv] = countKo(ko[lv], w);
    const have = has.filter(lv => n[lv] > 0);
    const miss = has.filter(lv => n[lv] === 0);
    /* 두 학년대 이상에 있는데 어딘가에 없을 때만 — 한 곳에만 있는 것은 정보량 차이다 */
    if (have.length >= 2 && miss.length) out.qualifier.push({ word: w, have, miss, counts: n });
  }
  /* 한 학년대에서만 빠진 것이 가장 수상하다 — 나머지 셋이 쓴 말을 한 곳만 안 썼다는 뜻이다.
     둘에서 빠진 것(2:2)은 학년대별 정보량 차이일 때가 많아 뒤로 민다.
     **빠진 곳이 L1 이라고 뒤로 밀지 않는다** — W51 의 실제 결함 둘(「대부분」·「등」)이
     바로 L1 에서만 빠진 것이었다. */
  out.qualifier.sort((x, y) => x.miss.length - y.miss.length || x.word.localeCompare(y.word, 'ko'));

  /* 2. 숫자가 어떤 학년대에는 있고 어떤 학년대에는 없다 (보고만) */
  const numOf = (t) => new Set((t.match(/[0-9][0-9,.]*/g) || []).map(x => x.replace(/[.,]$/, '')));
  const nums = {};
  for (const lv of has) nums[lv] = numOf(ko[lv]);
  const union = new Set(has.flatMap(lv => [...nums[lv]]));
  for (const v of union) {
    const have = has.filter(lv => nums[lv].has(v));
    const miss = has.filter(lv => !nums[lv].has(v));
    if (have.length >= 2 && miss.length) out.number.push({ value: v, have, miss });
  }

  /* 3. 한국어에 한정어가 있는데 그 학년대의 영어에는 대응어가 하나도 없다 */
  for (const lv of has) {
    if (!en[lv]) continue;                       /* L1 은 영어가 없다 */
    const koHits = QUALIFIERS.filter(w => countKo(ko[lv], w) > 0);
    const enHits = EN_QUALIFIERS.filter(w => countEn(en[lv], w) > 0);
    if (koHits.length && !enHits.length) out.english.push({ level: lv, koHits, enHits });
    else if (koHits.length >= 3 && enHits.length <= 1) out.english.push({ level: lv, koHits, enHits });
  }
  return out;
}

/* ── 명령줄 ── */
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  const strict = argv.includes('--strict');
  const names = argv.filter(x => !x.startsWith('--'));
  const db = JSON.parse(fs.readFileSync(path.join(HERE, 'articles.json'), 'utf8'));

  const list = [];
  if (argv.includes('--all')) list.push(...db.articles);
  for (const n of names) {
    if (fs.existsSync(n)) list.push(JSON.parse(fs.readFileSync(n, 'utf8')));
    else {
      const hit = db.articles.find(a => a.id === n);
      if (hit) list.push(hit);
      else console.error(`그런 지문이 없습니다: ${n}`);
    }
  }
  if (!list.length) { console.error('지문을 주세요 — 파일 경로나 지문 id, 또는 --all'); process.exit(1); }

  let flagged = 0;
  for (const a of list) {
    const d = levelDiff(a);
    const n = d.qualifier.length + d.english.length;
    if (!n && !d.number.length) { console.log(`\n### ${a.id} — 어긋나는 자리 없음`); continue; }
    flagged += n;
    console.log(`\n### ${a.id}`);
    for (const q of d.qualifier)
      console.log(`  ${q.miss.length === 1 ? '★' : ' '} 한정어 「${q.word}」 — 있음 ${q.have.join('·')} / 없음 ${q.miss.join('·')}`
        + `  (${LEVELS.filter(l => q.counts[l] !== undefined).map(l => `${l}:${q.counts[l]}`).join(' ')})`);
    for (const e of d.english)
      console.log(`  영어 ${e.level} — 한국어 한정어 ${e.koHits.length}개(${e.koHits.slice(0, 5).join('·')})에 견줘 영어 대응어 ${e.enHits.length}개`);
    if (d.number.length)
      console.log(`  숫자 — 학년대마다 다른 값 ${d.number.length}개 (정보량 차이일 수 있다): `
        + d.number.slice(0, 8).map(x => `${x.value}(없음 ${x.miss.join('·')})`).join(', '));
  }
  const sharp = list.reduce((s, a) => s + levelDiff(a).qualifier.filter(q => q.miss.length === 1).length, 0);
  console.log(`\n== 한정어·영어에서 어긋나는 자리 ${flagged}건 — 판정은 사람이 한다`);
  console.log(`   그 가운데 ★ ${sharp}건은 세 학년대에 있는데 한 곳에만 없다 — 먼저 본다`);
  if (strict && flagged) process.exitCode = 1;
}
