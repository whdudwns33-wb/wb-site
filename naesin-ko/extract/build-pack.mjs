#!/usr/bin/env node
/* WB 국어브레인 — 단원 폴더 하나 → 팩 초안 (추출 파이프라인 3단계, 한 줄짜리 입구)
 *
 *   node naesin-ko/extract/build-pack.mjs "~/WB 학습자료/naesin-ko/2026-2/2022-cheonjae-nomisuk-m2-2-U1"
 *
 * 폴더 규칙은 docs/자료-폴더-표준.md, 절차·검수 항목은 naesin-ko/extract/README.md 가 정본이다.
 *
 * 하는 일:
 *   ① 폴더 이름을 팩 id 로 검증 (서버가 받는 형식이어야 한다)
 *   ② PDF 마다 **내용으로** 시리즈를 판별 — 파일명은 안 본다(드라이브에서 한글이 깨진다)
 *   ③ 맞는 추출기로 돌린다
 *   ④ 여러 자료의 머리말 메타를 교차 보강한다 (학기는 서술형 공략에만, 작가는 문제집에만 있다)
 *   ⑤ 작품 단위로 병합한다 — 조각(patch)에 **팩 전역 유일 id 를 붙이는 것이 여기 책임이다**
 *   ⑥ pack/ 과 review/ 를 나눠 쓴다. 검수 부속물은 팩에 절대 안 들어간다
 *
 * 안 하는 일: 검수. 나오는 것은 초안이고, 사람이 보고 고친 뒤 관리 웹에 올린다(기획서 §7[3]).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import PC from '../pack-check.js';
import R from '../render.js';
import * as U from './spans-util.mjs';
import { buildIhae } from './build-ihae.mjs';
import { buildYoyak } from './build-yoyak.mjs';
import { buildDanwon } from './build-danwon.mjs';
import { buildSeosul } from './build-seosul.mjs';
import { buildBasic } from './build-basic.mjs';
import { buildPuri } from './build-puri.mjs';

const PACK_ID_RE = /^[A-Za-z0-9-]{3,60}$/;   // 서버(naesin-ko-api.mjs)와 같은 규칙
const HERE = path.dirname(new URL(import.meta.url).pathname);

/* ── 1단계: PDF → spans ──
   이미 뽑아 둔 .json 이 있으면 그것을 쓴다(재실행이 빠르고, python 없이도 돈다). */
function spansOf(file, cacheDir) {
  if (/\.json$/i.test(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const cache = path.join(cacheDir, path.basename(file).replace(/\.pdf$/i, '') + '.spans.json');
  if (fs.existsSync(cache) && fs.statSync(cache).mtimeMs > Math.max(fs.statSync(file).mtimeMs,
    fs.statSync(path.join(HERE, 'pdf-spans.py')).mtimeMs)) {
    return JSON.parse(fs.readFileSync(cache, 'utf8'));
  }
  const out = execFileSync('python3', [path.join(HERE, 'pdf-spans.py'), file],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cache, out);
  return JSON.parse(out);
}

/* ── _meta.txt — 자료에 인쇄되지 않은 것만 사람이 적는다 (실측으로 개정 연도 하나뿐) ── */
function readMetaTxt(dir) {
  const f = path.join(dir, '_meta.txt');
  if (!fs.existsSync(f)) return {};
  const out = {};
  fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach((line) => {
    const m = line.match(/^\s*([A-Za-z_]+)\s*:\s*(.+?)\s*$/);
    if (m) out[m[1]] = m[2];
  });
  return out;
}

/* 여러 자료의 머리말 메타를 합친다 — 먼저 채워진 값이 이긴다(빈 칸만 메운다) */
function mergeMeta(metas) {
  const out = {};
  metas.forEach((m) => {
    Object.keys(m || {}).forEach((k) => { if (!out[k] && m[k]) out[k] = m[k]; });
  });
  return out;
}

/* 작품 id — 한글은 팩 id 문자셋에 못 들어간다. 머리말 좌표에서 기계적으로 만든다.
   '1-1.(2)비린내라뇨!' → 'w-1-1-2'. 좌표가 없으면 순번으로 떨어진다. */
export function workIdFor(workKey, index) {
  const m = String(workKey || '').match(/^(\d+)-(\d+)\.\((\d+)\)/);
  if (m) return 'w-' + m[1] + '-' + m[2] + '-' + m[3];
  return 'w-' + String(index + 1).padStart(2, '0');
}
/* 앵커 문자열을 정본 본문의 표기로 맞춘다. 공백만 어긋난 경우를 되살리고,
   본문에 아예 없으면 null 을 준다(사람이 본다). */
function workLines(w) {
  const t = w.text || {};
  return [].concat(
    (t.stanzas || []).flatMap((s) => s.lines || []),
    t.paragraphs || [],
  );
}
function hasPassageText(text) {
  return (text?.paragraphs || workLines({ text })).some((line) => line.trim());
}

function missingPassageMarks(item, visiblePassage) {
  const stem = item.stem || '';
  const end = /\?|(?:고르|쓰|답하|서술하)시오[.!]/.exec(stem);
  const cut = end ? end.index + end[0].length : stem.length;
  const prompt = stem.slice(0, cut);
  // 발문 뒤에 예시가 인쇄되거나 <보기>에서 기호를 정의하는 독립 문항도 있다.
  const visible = [visiblePassage, item.bogi?.text, stem.slice(cut)].join(' ');
  const required = new Set(prompt.match(/[㉠-㉭]/g));
  for (const [, first, last] of prompt.matchAll(/([㉠-㉭])\s*[~～〜∼-]\s*([㉠-㉭])/g)) {
    for (let cp = first.charCodeAt(0) + 1; cp < last.charCodeAt(0); cp++) required.add(String.fromCharCode(cp));
  }
  return [...required].filter((mark) => !visible.includes(mark)).sort();
}

export function reanchor(w, anchorText) {
  const a = String(anchorText || '');
  if (!a) return null;
  const lines = workLines(w);
  for (const line of lines) if (line.includes(a)) return a;      // 그대로 있으면 손대지 않는다
  const squash = (x) => x.replace(/\s+/g, '');
  const target = squash(a);
  for (const line of lines) {
    const flat = squash(line);
    const at = flat.indexOf(target);
    if (at < 0) continue;
    /* 공백을 지운 자리로 원문의 구간을 되짚어 **정본 표기 그대로** 돌려준다 */
    let seen = 0, start = -1, end = -1;
    for (let i = 0; i < line.length; i++) {
      if (/\s/.test(line[i])) continue;
      if (seen === at) start = i;
      seen += 1;
      if (seen === at + target.length) { end = i + 1; break; }
    }
    if (start >= 0 && end > start) return line.slice(start, end);
  }
  return null;
}

export function reanchorSetMark(set, byId, mark) {
  const hits = (set.works || []).filter((ref) => !mark.workId || ref.workId === mark.workId).map((ref) => {
    const work = byId[ref.workId];
    const anchorText = work && reanchor(ref.text ? { text: ref.text } : work, mark.anchorText);
    return anchorText ? { ...mark, workId: ref.workId, anchorText } : null;
  }).filter(Boolean);
  /* 같은 기호가 여러 작품의 구절에 걸리면 첫 작품으로 임의 귀속하지 않는다. */
  return new Set(hits.map((h) => h.workId)).size === 1 ? hits[0] : null;
}

/* 조각을 붙일 작품을 찾는다. 좌표 키가 있으면 그것으로, 없으면 작품명으로 잇는다 —
   문제집 계열은 좌표 대신 제목·작가만 인쇄돼 있다. */
function findWork(works, patch) {
  if (patch.workKey) {
    const byKey = works.filter((w) => w._workKey === patch.workKey)[0];
    if (byKey) return byKey;
  }
  const title = (patch.title || '').trim();
  if (!title) return null;
  return works.filter((w) => (w.title || '').trim() === title)[0] || null;
}

/* ── 같은 개념을 가리키는 빈칸 병합 (§2.2-2) ──
   자료는 같은 핵심어를 여러 자리에서 뚫는다. 이해완성과 요약노트가 같은 표의 같은 칸을
   각각 뚫고, 이해 전략 절이 본문의 같은 개념을 또 뚫는다. 그대로 두면 학습량이 개념 수가
   아니라 **지면 수**에 비례한다 — 실측 1단원에서 빈칸 328개, 안정화까지 하루 66개였다.

   두 갈래로 합친다:
     ① 같은 path + 같은 정답 → 두 자료가 같은 자리를 뚫은 것. 의심의 여지가 없다.
     ② 같은 정답 (path 는 달라도) → 같은 개념을 다른 문장에서 뚫은 것.
        **한 글자 정답은 여기서 뺀다** — '원'·'배'·'집' 같은 것은 같은 글자라고 같은 개념이 아니다.

   합치면서 문맥을 버리지 않는다. 나머지 문맥은 alts 로 남겨 회전마다 다른 문장으로 묻는다 —
   같은 문장을 네 번 채우면 문장을 외우고, 다른 문장에서 꺼내야 개념을 외운다(인출 변이).
   대표 문맥은 정본에 가까운 것부터 고른다(개관·본문 > 구성·날개풀이 > 전략·출제 Point). */
const PATH_RANK = (p) => {
  const x = String(p || '');
  if (x.startsWith('overview')) return 0;
  if (x.startsWith('text')) return 1;
  if (x.startsWith('composition')) return 2;
  if (x.startsWith('lineNotes')) return 3;
  return 4;
};
const ALT_MAX = 3;          // 대표 1 + 변이 3 = 회전 4번이면 한 바퀴 돈다

export function mergeBlanks(work, opts) {
  opts = opts || {};
  const minLen = opts.minLen == null ? 2 : opts.minLen;
  const groups = new Map();
  (work.blanks || []).forEach((b, i) => {
    const ans = (b.answers || []).map((x) => String(x).trim()).join('/');
    /* 짧은 정답은 정답만으로 묶지 않는다 — 자리가 같을 때만 같은 것으로 본다 */
    const key = ans.length >= minLen ? 'a|' + ans : 'p|' + b.path + '|' + ans;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ b, i });
  });

  const out = [];
  let merged = 0;
  const log = [];
  groups.forEach((g) => {
    if (g.length === 1) { out.push(g[0].b); return; }
    /* 이해완성 것을 먼저 세운다 — 정본 문맥이 대표가 되게 */
    g.sort((x, y) => {
      const r = PATH_RANK(x.b.path) - PATH_RANK(y.b.path);
      if (r) return r;
      const s = (x.b.id.includes(':bl-') ? 0 : 1) - (y.b.id.includes(':bl-') ? 0 : 1);
      return s || (x.i - y.i);
    });
    const head = { ...g[0].b };
    const rest = g.slice(1);
    /* 변이는 **서로 다른 문장**이어야 뜻이 있다. 자료에는 같은 줄이 잘려 두 번 들어오는
       경우가 있어(연 요지가 다음 줄로 이어지면서 각각 빈칸이 된다) 글자 비교만으로는 못 거른다.
       한쪽이 다른 쪽에 통째로 들어 있으면 같은 문장으로 보고 **긴 쪽만** 남긴다. */
    const key = (t) => String(t || '').replace(/[□\s]/g, '');
    let pool = rest.map((x) => ({ text: x.b.text, slot: x.b.slot || 0, path: x.b.path, label: x.b.label }));
    pool = pool.filter((c) => {
      const k = key(c.text), h = key(head.text);
      return k && !(h.includes(k) || k.includes(h) && k.length <= h.length);
    });
    pool.sort((a, b2) => key(b2.text).length - key(a.text).length);   // 긴 문맥부터
    const alts = [];
    pool.forEach((c) => {
      if (alts.length >= ALT_MAX) return;
      const k = key(c.text);
      if (alts.some((a) => key(a.text).includes(k) || k.includes(key(a.text)))) return;
      alts.push(c);
    });
    if (alts.length) head.alts = alts;
    head.mergedCount = g.length;
    out.push(head);
    merged += g.length - 1;
    log.push({ answers: head.answers, kept: head.id, paths: g.map((x) => x.b.path), n: g.length });
  });

  /* 원래 순서를 지킨다 — 검수자가 지면 순서로 훑는다 */
  const pos = new Map();
  (work.blanks || []).forEach((b, i) => pos.set(b.id, i));
  out.sort((a, b) => pos.get(a.id) - pos.get(b.id));
  work.blanks = out;
  return { merged, log };
}

function quarantineRecords(works, sets, items, quarantined) {
  const codesIn = (entry) => [...new Set(JSON.stringify(entry).match(/\p{Co}/gu) || [])]
    .map((ch) => 'U+' + ch.codePointAt(0).toString(16).toUpperCase()).sort();
  const excluded = (kind, id, entry, reason) => {
    const codes = codesIn(entry);
    if (!codes.length && !reason) return false;
    quarantined.push({ kind, id, reason: codes.length ? 'private-use' : reason, codes, entry });
    return true;
  };
  const removedWorks = new Set(), removedSets = new Set(), removedBlanks = new Set();
  const cleanWorks = works.filter((w) => {
    const blankCount = w.blanks.length;
    w.blanks = w.blanks.filter((b) => {
      if (!excluded('blank', b.id, b, PC.blankSlotInRange(b) ? null : 'blank-slot')) return true;
      removedBlanks.add(b.id);
      return false;
    });
    // 지문 전용 작품은 소단원 복원 빈칸이 격리 검사를 통과했을 때만 승격한다.
    if (!w.hasCanon && w.blanks.length) w.hasCanon = true;
    const { _workKey, ...work } = w;
    const allBlanksRemoved = w.hasCanon && blankCount && !w.blanks.length;
    if (!excluded('work', w.workId, work, allBlanksRemoved ? 'no-usable-blanks' : null)) return true;
    removedWorks.add(w.workId);
    return false;
  });
  const cleanSets = sets.filter((s) => {
    const broken = s.works.concat(s.marks || []).some((ref) => removedWorks.has(ref.workId));
    if (!excluded('set', s.setId, s, broken ? 'quarantined-work' : null)) return true;
    removedSets.add(s.setId);
    return false;
  });
  const cleanItems = items.filter((it) => {
    const reason = removedSets.has(it.setId) ? 'quarantined-set' :
      removedWorks.has(it.workId) ? 'quarantined-work' :
      (it.targetRefs || []).some((ref) => ref.startsWith('b-') && removedBlanks.has(ref.slice(2))) ? 'quarantined-blank' : null;
    return !excluded('item', it.id, it, reason);
  });
  return { works: cleanWorks, sets: cleanSets, items: cleanItems };
}

/* ── 지문 세트 살리기 ──
   추출기는 자기 파일만 본다. 그래서 "이 지문이 어느 작품인가"를 못 정하면 세트를 통째로
   검수로 내리고, 그 세트를 가리키던 문항도 함께 빠진다(실측 16문항). 그런데 폴더 전체를 보는
   병합기에는 답이 있는 경우가 많다 — 여기서 세 가지를 해결한다.

   ① 제목은 있는데 그 작품의 이해완성이 폴더에 없다 (시조 '산버들…', 소설 '축구공과…').
      → **정본 없는 작품(hasCanon:false)** 을 만들어 세우고 지문은 발췌로 담는다.
         hasCanon:false 는 '개념 단위가 없다'는 뜻이고 실제로 그렇다 — 거짓말이 아니다.
   ② 제목이 아예 인쇄돼 있지 않은 발췌.
      → 그 자료에서 **제목 있는 발췌 작품이 정확히 하나뿐일 때만** 그것으로 본다.
         인쇄물이 제목을 맨 앞에 한 번만 찍기 때문이다. 후보가 둘 이상이면 추론하지 않는다.
         추론한 것은 review.inferred 에 남겨 검수에서 확인하게 한다.
   ③ 세트가 살아나면 그 세트를 가리키던 문항도 함께 돌아온다.

   못 살리는 것은 그대로 검수로 간다. 지문 없는 문항을 팩에 내는 일은 없다. */

const SLUG = (n) => 'w-ex-' + String(n).padStart(2, '0');

function textFromLines(lines, prose) {
  const xs = (lines || []).map((x) => String(x)).filter((x) => x.trim());
  if (!xs.length) return null;
  return prose ? { paragraphs: xs } : { stanzas: [{ no: 1, lines: xs }] };
}

function tailCitation(lines) {
  const xs = (lines || []).map((x) => String(x || '').trim()).filter(Boolean);
  for (let i = xs.length - 1; i >= Math.max(0, xs.length - 2); i--) {
    const ln = xs[i];
    let m = ln.match(/^(?:[-―─]\s*)?([^,「<『()\d]{1,18}?)\s*,\s*(?:「([^」]{1,40})」|<([^>]{1,40})>|『([^』]{1,40})』)(?:\s*[-―─])?$/);
    if (m) return { author: m[1].trim(), title: (m[2] || m[3] || m[4]).trim() };
    m = ln.match(/^(?:[-―─]\s*)?(?:「([^」]{1,40})」|<([^>]{1,40})>|『([^』]{1,40})』)\s*,\s*([^,\-―─()\d]{1,18}?)(?:\s*[-―─])?$/);
    if (m) return { title: (m[1] || m[2] || m[3]).trim(), author: m[4].trim() };
  }
  return null;
}

export function resolveSets(results, works, opts) {
  opts = opts || {};
  const cleanTitle = (s) => String(s || '').replace(/^\s*\([가-하]\)\s*/, '').trim();
  const cleanRound = (s) => cleanTitle(s).replace(/^\d+(?:-\d+)?(?:\.|\s+)\s*(?:\(\d+\)\s*)?/, '')
    .replace(/\s*\((?:\d+\s*회|0\d)\)\s*$/, '').trim();
  const hasCanonWorks = works.some((w) => w.hasCanon);
  const byTitle = {};
  works.forEach((w) => { if (w.title) byTitle[cleanTitle(w.title)] = w; });
  const added = [], inferred = [], stillPending = [];
  let exN = 0;
  /* 제목이 생략된 재수록은 폴더 안의 제목 있는 본문과 대조한다. 여러 작품에 일치하면
     고르지 않는다. 파일·회차가 같다는 이유만으로 작품을 추측하지 않는다. */
  const squash = (s) => String(s || '').replace(/[\s㉠-㉭]/g, '');
  const bodies = works.filter((w) => w.title).map((w) => ({ title: cleanTitle(w.title), text: squash(workLines(w).join('')) }));
  results.forEach((r) => ((r.out.review || {}).candidates || []).forEach((c) => {
    if (c.kind !== 'setText') return;
    const lessonHeading = r.extractor === 'puri' && Boolean(c.title);
    if (!c.title) {
      const cited = tailCitation(c.body || c.lines);
      if (cited) { c.title = cited.title; if (!c.author && cited.author) c.author = cited.author; }
    }
    if (c.title) bodies.push({ title: cleanTitle(c.title), text: squash((c.body || c.lines || []).join('')), lessonHeading });
  }));
  results.filter((r) => r.series === 'concept1' && r.out.work.title).forEach((r) => {
    /* 개념완성의 인용 구절도 작품을 특정하는 근거다. 전문이 없는 소설은 다른 문제지의
       발췌가 이 구절들과 실제로 일치할 때만 연결한다. */
    bodies.push({ title: cleanTitle(r.out.work.title), text: squash(U.plainText(r.doc)) });
  });
  function matchedTitle(c, sectionTitle) {
    const samples = [...new Set((c.lines || c.body || []).map(squash).filter((s) => s.length >= 10))];
    const matches = bodies.filter((b) => {
      // 풀이 예제의 제목은 소단원 머리말이다. 다른 소단원의 인용문에 그 제목이 덮이지 않게 한다.
      if (b.lessonHeading && b.title !== sectionTitle) return false;
      const matched = samples.filter((s) => b.text.includes(s));
      return matched.length >= 2 && matched.join('').length >= 30 || matched.some((s) => s.length >= 40);
    });
    const sourced = matches.filter((b) => !b.lessonHeading);
    const hits = new Set((sourced.length ? sourced : matches).map((b) => b.title));
    return hits.size === 1 ? [...hits][0] : null;
  }

  results.forEach((r) => {
    const review = r.out.review || {};
    const pend = (review.pending || []).filter((p) => p.kind === 'set');
    if (!pend.length) return;
    const sectionTitle = cleanRound(r.out.meta?.workTitle || r.out.meta?.roundTitle || r.out.meta?.unitTitle);
    const sectionFallback = !hasCanonWorks ? sectionTitle : '';
    /* 이 자료의 setText 후보 — 단원집중은 세트 본문을 pending 에 안 담고 후보로만 낸다 */
    const texts = {};
    (review.candidates || []).filter((c) => c.kind === 'setText').forEach((c) => {
      texts[c.setId + '|' + (c.label || '')] = c;
    });
    /* ② 규칙의 근거: 이 자료에서 제목이 있는 발췌 작품의 목록 */
    const titledExcerpts = new Set();
    pend.forEach((p) => (p.works || []).forEach((w) => {
      if (w.kind === 'excerpt' && w.title) titledExcerpts.add(cleanTitle(w.title));
    }));
    Object.keys(texts).forEach((k) => {
      const c = texts[k];
      if ((c.kind2 === 'excerpt' || c.prose) && c.title) titledExcerpts.add(cleanTitle(c.title));
    });
    const soleExcerpt = titledExcerpts.size === 1 ? [...titledExcerpts][0] : null;

    pend.forEach((p) => {
      const refs = [];
      let ok = true;
      (p.works || []).forEach((w) => {
        const cand = texts[p.setId + '|' + (w.label || '')] || {};
        const cited = !w.title && !cand.title ? tailCitation(cand.body || cand.lines) : null;
        let title = cleanTitle(w.title || cand.title || (cited && cited.title));
        if (cited && cited.author && !w.author && !cand.author) cand.author = cited.author;
        let byInference = false;
        let match = null;
        let bySection = false;
        if (!title && r.series !== 'mock') match = matchedTitle(cand, sectionTitle);
        const isExcerpt = w.kind === 'excerpt' || cand.kind2 === 'excerpt' || cand.prose;
        if (!title && r.series !== 'mock' && (match || isExcerpt && soleExcerpt)) { title = match || soleExcerpt; byInference = true; }
        // 여러 단원을 섞은 시험지는 작품명을 추정하지 않고 지면의 제시문대로 담는다.
        if (!title && r.series === 'mock') title = '제시문 ' + (exN + 1);
        if (!title && sectionFallback) { title = sectionFallback; byInference = true; bySection = true; }
        if (!title) { ok = false; return; }

        let work = byTitle[title];
        const kind = work?.hasCanon ? w.kind || cand.kind2 || 'full' : 'excerpt';
        const body = hasPassageText(w.text) ? w.text
          : textFromLines(cand.body || cand.lines, kind === 'excerpt' && (w.kind === 'excerpt' || cand.kind2 === 'excerpt'));
        /* 정본이 없는 작품의 발췌와 추출기가 본문을 따로 준 참조는 실제 글줄이 있어야 한다. */
        if (kind === 'excerpt' && !hasPassageText(body)) {
          p.reason = 'empty-passage';
          p.why = '발췌 지문의 본문을 읽지 못했습니다';
          ok = false; return;
        }
        if (!work) {
          /* 정본이 없는 작품을 세운다 — 이 팩에서는 지문으로만 쓰인다 */
          exN += 1;
          work = {
            workId: SLUG(exN), title, author: (w.author || cand.author || '').trim(),
            kind: (w.kind === 'excerpt' || cand.kind2 === 'excerpt') ? 'novel' : 'poem',
            hasCanon: false, isExternal: false, unitPath: '',
            overview: { genre: [], material: '', tone: [], theme: '', features: [] },
            composition: [], text: { stanzas: [] }, lineNotes: [], marks: [],
            keywords: [], rhetoric: [], features: [], vocab: [],
            checklist: [], examPoints: [], appreciationPoints: [], blanks: [], notes: [],
          };
          works.push(work); byTitle[title] = work;
          added.push({ workId: work.workId, title, series: r.series, why: '이 작품의 이해완성이 폴더에 없어 지문 전용 작품으로 세웠습니다(정본 없음)' });
        } else if (!work.author) {
          /* 같은 작품의 발췌가 여러 번 실리는데 작가는 맨 앞 한 번만 인쇄된다 —
             먼저 만난 조각에 작가가 없었으면 뒤에서 채운다(제목 표시줄이 '작품 ·' 로 끝나지 않게). */
          const a = (w.author || cand.author || '').trim();
          if (a) work.author = a;
        }
        const ref = { label: w.label || '', workId: work.workId, kind };
        if (kind === 'excerpt') ref.text = body;
        const pre = w.prefaceSummary || cand.preface;
        if (pre) ref.prefaceSummary = pre;
        if (byInference) {
          inferred.push({ setId: p.setId, label: ref.label, workId: work.workId, title,
            why: match ? '제목이 생략된 본문이 폴더 안 제목 있는 본문과 유일하게 일치했습니다 — 검수에서 확인하세요'
              : bySection ? '정본 없는 단원의 무제 지문을 소단원 제목으로 묶었습니다 — 검수에서 확인하세요'
              : '제목이 지면에 없어 이 자료의 유일한 발췌 작품으로 보았습니다 — 검수에서 확인하세요' });
        }
        refs.push(ref);
      });
      if (!ok || !refs.length) { stillPending.push(p); return; }
      const set = { setId: p.setId, works: refs };
      if (p.marks) set.marks = p.marks;
      r.out.sets = (r.out.sets || []).concat([set]);
    });
    /* 살린 세트는 pending 에서 뺀다 */
    review.pending = (review.pending || []).filter((p) => p.kind !== 'set' || stillPending.includes(p));
  });
  return { added, inferred, stillPending };
}

export function buildPack(dir, opts) {
  opts = opts || {};
  const packId = opts.packId || path.basename(dir.replace(/\/+$/, ''));
  const mockId = packId.match(/^(\d{4})-[a-z0-9-]+-m[1-3]-[12]-MOCK$/);
  const errors = [], warns = [], report = [], todo = [];
  if (!PACK_ID_RE.test(packId)) {
    errors.push(`폴더 이름이 팩 id 형식이 아니에요: '${packId}' — 영문 소문자·숫자·하이픈 3~60자.` +
      ' docs/자료-폴더-표준.md §2 를 보세요.');
    return { packId, errors, warns, report, todo, pack: null, review: null };
  }

  const files = fs.readdirSync(dir)
    .filter((f) => /\.(pdf|json)$/i.test(f) && !/^_/.test(f) && !/\.spans\.json$/i.test(f))
    .sort()
    .map((f) => path.join(dir, f));
  if (!files.length) errors.push('PDF가 없어요. 단원 폴더에 자료를 넣어 주세요.');

  /* --out 을 주면 캐시도 그쪽에 — 드라이브 단원 폴더에 추출 글자가 쌓여 동기화되지 않게 */
  const cacheDir = (opts && opts.spansDir) || path.join(dir, '_spans');
  const found = [], skipped = [];
  files.forEach((file) => {
    let doc;
    try { doc = spansOf(file, cacheDir); }
    catch (e) { skipped.push({ file: path.basename(file), reason: '파일을 읽지 못했습니다: ' + String(e.message).slice(0, 120) }); return; }
    if (!doc || !Array.isArray(doc.pages) || doc.pages.some((p) => !p || !Array.isArray(p.lines) ||
      p.lines.some((l) => !l || !Array.isArray(l.spans)))) {
      skipped.push({ file: path.basename(file), reason: 'PDF span 문서 형식이 아닙니다' }); return;
    }
    U.restoreChoiceImages(doc);
    const det = U.detectSeries(doc);
    if (!det.series || !det.extractor) {
      /* 판별 실패는 추측하지 않고 사람에게 넘긴다 — 엉뚱한 추출기에 넣으면 조용히 망가진다 */
      skipped.push({ file: path.basename(file), series: det.series,
        reason: det.series === 'grammarNote' ? '개념노트의 판면 정리·연습은 빈칸 정본으로 확정할 수 없습니다'
          : det.series ? '현재 추출기가 읽는 문제+정답·해설 형식이 아닙니다' : '시리즈를 판별하지 못했습니다' });
      return;
    }
    if (!det.confident) warns.push(`${path.basename(file)}: 머리말 태그가 없어 색·마커로 판별했어요(${U.SERIES_LABEL[det.series]}). 결과를 한 번 더 보세요.`);
    found.push({ file, doc, series: det.series, extractor: det.extractor });
  });
  if (skipped.length) warns.push(`앱에 아직 안 들어가는 자료 ${skipped.length}개(${skipped.map((s) => s.file).join(' · ')}) — 이유는 review.skipped 에 남겼습니다.`);

  /* ── 시리즈별 추출 ──
     **2패스다.** 문제집 계열은 지문 세트를 만들 때 '이 제목이 어느 workId 인가'를 알아야 하는데,
     그 id 는 이해완성이 만든다. 순서를 안 지키면 세트가 통째로 안 나오고 문항이 지문 없이 나간다. */
  const metaTxt = readMetaTxt(dir);
  const scope = (metaTxt.scope || '').trim() || null;
  const results = [];
  const runIhae = (f) => {
    try { results.push({ ...f, out: buildIhae(f.doc, { workId: 'TBD', concept: f.series === 'concept1' }) }); }
    catch (e) { errors.push(`${path.basename(f.file)}(이해완성) 추출 중 오류: ${String(e.message).slice(0, 200)}`); }
  };
  found.filter((f) => f.extractor === 'ihae').forEach(runIhae);

  /* 1패스 결과로 작품 정본을 세우고 id를 정한다 */
  let works = [];
  results.filter((r) => r.extractor === 'ihae').forEach((r, i) => {
    if (!r.out.work.title) {
      r.out.review = { pending: [{ kind: 'work', reason: 'missing-title', file: path.basename(r.file),
        why: '작품명이 없는 이해완성 개념 자료는 작품 정본으로 내보내지 않습니다', work: r.out.work }] };
      warns.push(`${path.basename(r.file)}: 작품명이 없는 개념 자료를 review.pending 으로 옮겼어요.`);
      return;
    }
    /* 이해완성 머리말 '1-1.(1)저녁 항구' 의 좌표 문자열이 시리즈끼리의 조인 키다 */
    const raw = r.doc.pages.flatMap((p) => p.lines.map((l) => U.joinSpans(l.spans))).join('\n')
      .match(/(\d+-\d+\.\(\d+\)[^\n]{0,40})/);
    const workKey = raw ? raw[1] : r.out.work.title;
    const workId = workIdFor(workKey, i);
    const w = r.out.work;
    w.workId = workId;
    w._workKey = workKey;
    w.blanks.forEach((b, n) => { b.id = U.blankId(workId, 'ihae', n + 1); });
    works.push(w);
  });
  const workIds = {};
  works.forEach((w) => { if (w.title) workIds[w.title] = w.workId; });
  const grammarWorkId = 'w-' + packId;

  /* 2패스 — 이제 제목→workId 를 넘길 수 있다 */
  const perSeries = {};
  found.forEach((f) => { perSeries[f.extractor] = (perSeries[f.extractor] || 0) + 1; });
  const seen = {};
  found.filter((f) => f.extractor !== 'ihae').forEach((f) => {
    const base = path.basename(f.file);
    const o = { workIds, sourceSeries: U.SERIES_LABEL[f.series], sourceFile: base };
    if (f.series === 'grammarBasic' || f.series === 'grammarAdvanced') o.grammarWorkId = grammarWorkId;
    if (scope) o.scope = scope;
    /* 같은 시리즈 파일이 여럿이면(단원집중 1~5회, 서술형 01~03) 문항·세트 번호가 겹친다 — 파일마다 scope 를 가른다 */
    if (f.series === 'mock') {
      o.scope = U.mockHeading(f.doc).scope;
    } else if (perSeries[f.extractor] > 1) {
      seen[f.extractor] = (seen[f.extractor] || 0) + 1;
      o.scope = (scope ? scope + '-' : '') + 'f' + String(seen[f.extractor]).padStart(2, '0');
    }
    try {
      if (f.series === 'yoyak') results.push({ ...f, out: buildYoyak(f.doc, o) });
      else if (f.extractor === 'danwon') results.push({ ...f, out: buildDanwon(f.doc, o) });
      else if (f.extractor === 'basic') results.push({ ...f, out: buildBasic(f.doc, o) });
      else if (f.extractor === 'puri') results.push({ ...f, out: buildPuri(f.doc, o) });
      else if (f.series === 'seosul') results.push({ ...f, out: buildSeosul(f.doc, o) });
    } catch (e) {
      const msg = String(e.message).slice(0, 200);
      /* 보조 상품(실력완성·풀이완성·대표유형·개념완성 step2) 파일 하나의 추출 실패는 단원 오류가 아니라
         경고로 내리고 그 파일만 빼고 팩을 만든다(정본·단원집중·서술형 계열의 실패 정책은 그대로). */
      if (f.extractor === 'basic' || f.extractor === 'puri') {
        skipped.push({ file: base, series: f.series, reason: msg });
        warns.push(`${base}(${U.SERIES_LABEL[f.series]}) 추출 중 오류(건너뜀): ${msg}`);
      } else {
        errors.push(`${base}(${U.SERIES_LABEL[f.series]}) 추출 중 오류: ${msg}`);
      }
    }
  });

  const meta = mergeMeta(results.map((r) => r.out.meta).concat([metaTxt]));
  let grammarWork;
  if (results.some((r) => (r.out.sets || []).some((set) => set.works.some((ref) => ref.workId === grammarWorkId)))) {
    grammarWork = { workId: grammarWorkId, title: metaTxt.unit || '문법 제시문', kind: 'grammar', hasCanon: false, blanks: [] };
    works.push(grammarWork);
  }
  const revision = metaTxt.revision || mockId?.[1];
  if (!revision) {
    todo.push('개정 연도(revision)가 자료 어디에도 인쇄돼 있지 않아요 — _meta.txt 에 `revision: 2022` 처럼 적어 주세요.');
  }

  /* ── 조각 병합 — 팩 전역 유일 id 를 붙이는 것이 여기 책임이다 ── */
  const orphans = [], unanchored = [], reanchored = [];
  results.forEach((r) => {
    (r.out.patches || []).forEach((p) => {
      const w = findWork(works, p);
      if (!w) { orphans.push({ series: r.series, workKey: p.workKey || p.title }); return; }
      if (!w.author && p.author) w.author = p.author;
      (p.blanks || []).forEach((b, n) => {
        w.blanks.push({ ...b, id: U.blankId(w.workId, r.series, n + 1) });
      });
      (p.vocab || []).forEach((v, n) => {
        /* 검증기는 작품 내 유일만 보지만 engine 의 상태 키가 평면이라 실제로는 전역 유일이어야 한다 */
        w.vocab.push({ ...v, id: 'v-' + w.workId + '-' + String(n + 1).padStart(3, '0') });
      });
      ['checklist', 'examPoints', 'keywords', 'rhetoric', 'appreciationPoints'].forEach((k) => {
        if (Array.isArray(p[k]) && p[k].length) w[k] = (w[k] || []).concat(p[k]);
      });
      /* ㉠ 기호는 문제집 지면에서 오고 본문은 이해완성에서 온다. 두 지면의 띄어쓰기가
         어긋나면(밑줄이 span 을 가르면서 공백이 먹힌다 — 실측 '있다우리 집 현관에서')
         검증기가 '앵커가 본문에 없다'로 배포를 막는다. 양쪽을 다 가진 건 병합기뿐이라
         여기서 맞춘다: 공백을 무시하고 찾아 **정본 쪽 표기로 고쳐 넣는다.**
         그래도 못 찾으면 버리지 않고 검수로 넘긴다 — 조용히 지우면 기호가 사라진 걸 아무도 모른다. */
      (p.marks || []).forEach((mk) => {
        const fixed = reanchor(w, mk.anchorText);
        if (fixed) {
          /* 고쳐서 붙였다면 두 지면의 표기가 다르다는 뜻이다. 정본은 그대로 두되(원문 보존,
             pack-schema 원칙 3) **말은 한다** — 같은 시가 자료마다 다르게 조판돼 있다는 사실은
             검수자가 알아야 하고, 조용히 맞춰 버리면 아무도 모른다. */
          if (fixed !== mk.anchorText) {
            reanchored.push({ workId: w.workId, title: w.title, series: r.series,
              symbol: mk.symbol || '', from: mk.anchorText, to: fixed });
          }
          w.marks.push({ ...mk, anchorText: fixed });
        } else {
          unanchored.push({ workId: w.workId, title: w.title, series: r.series, mark: mk });
        }
      });
      /* check 는 대조용이지 값이 아니다 — 어긋나면 경고만 내고 정본을 덮어쓰지 않는다 */
      const chk = p.check && p.check.overview;
      if (chk && w.overview) {
        ['material', 'theme'].forEach((k) => {
          if (chk[k] && w.overview[k] && chk[k] !== w.overview[k]) {
            warns.push(`${w.title}: ${U.SERIES_LABEL[r.series]}의 ${k} 가 이해완성과 달라요 — 검수에서 어느 쪽을 쓸지 정하세요.`);
          }
        });
      }
    });
  });
  if (reanchored.length) {
    warns.push(`기호 앵커 ${reanchored.length}곳의 띄어쓰기가 자료마다 달라 정본 표기로 맞췄어요 —` +
      ' 원문은 고치지 않았습니다. 어느 쪽이 맞는지는 검수(review.reanchored)에서 보세요.');
  }
  unanchored.forEach((u) => {
    warns.push(`${u.title}: ${U.SERIES_LABEL[u.series]}의 기호 '${u.mark.symbol || '?'}' 를 본문에서 못 찾았어요` +
      ` — 앵커 '${String(u.mark.anchorText || '').slice(0, 24)}…'. 검수에서 붙이세요(팩에는 안 넣었습니다).`);
  });
  orphans.forEach((o) => {
    warns.push(`${U.SERIES_LABEL[o.series]}의 조각 '${o.workKey}' 을 붙일 작품을 못 찾았어요 —` +
      ' 그 작품의 이해완성 파일이 폴더에 없거나 제목 표기가 달라요.');
  });

  /* 추출기가 '어느 작품인지 몰라' 내린 세트를 폴더 전체를 보고 살린다 —
     세트가 살아야 그 세트를 가리키던 문항도 돌아온다 */
  const solved = resolveSets(results, works);
  if (solved.added.length) {
    solved.added.forEach((a) => warns.push(
      `'${a.title}' 을 지문 전용 작품(${a.workId})으로 세웠습니다 — 이 작품의 이해완성이 폴더에 없어` +
      ' 개념 단위(빈칸)는 없습니다. 이해완성을 넣으면 정본이 붙습니다.'));
  }
  solved.inferred.forEach((x) => warns.push(
    `${x.setId}${x.label ? ' ' + x.label : ''} 의 제목이 지면에 없어 '${x.title}' 로 보았습니다 —` +
    ` ${x.why}`));

  /* 개념완성은 전문 대신 개념 표·인용 구절만 싣는다. 빈칸 정본을 유지하면서 읽기
     화면이 비지 않게, 확인된 세트의 가장 긴 발췌를 쓰고 전문이 아니라는 출처를 남긴다. */
  const reconstructedTexts = [];
  works.filter((w) => w.hasCanon && !workLines(w).length).forEach((w) => {
    const choices = [];
    results.forEach((r) => {
      (r.out.review && r.out.review.candidates || []).filter((c) => c.kind === 'setText' &&
        String(c.title || '').replace(/^\s*\([가-하]\)\s*/, '').trim() === w.title.trim()).forEach((c) => {
        const text = textFromLines(c.body || c.lines, c.prose || c.kind2 === 'excerpt');
        if (text) choices.push({ text, series: r.series, setId: c.setId });
      });
      (r.out.sets || []).forEach((set) => {
        const paragraphs = set.works.filter((ref) => ref.workId === w.workId && ref.text && ref.text.paragraphs)
          .flatMap((ref) => ref.text.paragraphs);
        if (paragraphs.length) choices.push({ text: { paragraphs }, series: r.series, setId: set.setId });
      });
    });
    choices.sort((a, b) => JSON.stringify(b.text).length - JSON.stringify(a.text).length);
    if (choices.length) {
      w.text = choices[0].text;
      w.textSource = { kind: 'excerpt', series: U.SERIES_LABEL[choices[0].series], setId: choices[0].setId };
      if (w.text.paragraphs) w.kind = 'novel';
      reconstructedTexts.push({ workId: w.workId, title: w.title, ...w.textSource });
      warns.push(`${w.title}: 개념 자료에 전문이 없어 문제지의 가장 긴 발췌를 읽기 본문으로 담았어요 — 전문 복원은 아닙니다(review.reconstructedTexts).`);
    } else {
      warns.push(`${w.title}: 개념 빈칸은 있지만 읽기 본문을 못 찾았어요 — 작품 전문을 검수에서 보완하세요.`);
    }
  });

  /* ── 지문 세트·문항 ──
     **지문 없이 나가는 문항을 막는 게 여기 책임이다.** 추출기는 지문 세트가 미심쩍으면
     그 세트만 검수로 내리는데, 그 세트를 가리키던 문항은 그대로 남아 팩에 실린다 —
     학생 화면에 '(라)를 …' 이라고 묻는데 (라)가 한 글자도 안 보이는 문항이 된다.
     검증기는 setId 가 **있을 때만** 참조를 보므로 이걸 못 잡는다(오류 0으로 통과한다). */
  let sets = [], items = [];
  const dropped = [], passages = new Map();
  const unresolved = new Map(solved.stillPending.map((p) => [p.setId, p]));
  const byId = {};
  works.forEach((w) => { byId[w.workId] = w; });
  results.forEach((r) => {
    (r.out.sets || []).forEach((set) => {
      if (!set.works.length || set.works.some((ref) => !hasPassageText(
        ref.kind === 'excerpt' ? ref.text : ref.text || byId[ref.workId]?.text,
      ))) {
        const pendingSet = { kind: 'set', reason: 'empty-passage', setId: set.setId, works: set.works,
          why: '지문 세트에 본문이 없는 작품이 있습니다' };
        r.out.review.pending.push(pendingSet);
        unresolved.set(set.setId, pendingSet);
        return;
      }
      /* 세트가 가진 ㉠ 앵커도 정본 표기로 맞춘다 — 작품 patch 만 맞추면 세트 쪽이 안 맞아
         '㉠와 ㉡의 공통점을 쓰시오' 문항의 지문에 표시가 안 뜬다(같은 시가 자료마다
         띄어쓰기가 다르다). 못 맞추면 그 기호만 빼고 검수로 넘긴다. */
      if (Array.isArray(set.marks) && set.marks.length) {
        const kept = [];
        set.marks.forEach((mk) => {
          const fixedMark = reanchorSetMark(set, byId, mk);
          const w = byId[fixedMark && fixedMark.workId] || byId[mk.workId] || (set.works || []).map((ref) => byId[ref.workId]).filter(Boolean)[0];
          if (!w) { kept.push(mk); return; }
          if (!fixedMark) { unanchored.push({ workId: w.workId, title: w.title, series: r.series, setId: set.setId, mark: mk }); return; }
          if (fixedMark.anchorText !== mk.anchorText) {
            reanchored.push({ workId: w.workId, title: w.title, series: r.series, setId: set.setId,
              symbol: mk.symbol || '', from: mk.anchorText, to: fixedMark.anchorText });
          }
          kept.push(fixedMark);
        });
        set.marks = kept;
      }
      sets.push(set);
      passages.set(set.setId, R.passageHtml({ sets: [set], works }, set));
    });
  });
  results.forEach((r) => {
    (r.out.items || []).forEach((it) => {
      const work = byId[it.workId];
      const passage = it.setId ? passages.get(it.setId) : hasPassageText(work?.text) && R.poemHtml(work);
      const needsPassage = it.setId || (/(?:윗글|이\s*글|\([가-하]\))/.test(it.stem || '') && !it.bogi?.text);
      const pendingSet = unresolved.get(it.setId);
      const missingMarks = missingPassageMarks(it, passage);
      if ((!passage && needsPassage) || missingMarks.length) {
        const reason = !passage && needsPassage ? pendingSet?.reason || (pendingSet ? 'unresolved-set' : 'no-passage')
          : 'missing-passage-mark';
        const why = reason === 'missing-passage-mark' ? `발문이 가리키는 기호(${missingMarks.join(', ')})를 지문·보기에서 찾지 못했습니다`
          : pendingSet?.why || '문항에 대응하는 지문 시작 표시/작품을 찾지 못했습니다';
        dropped.push({ series: r.series, file: path.basename(r.file || ''), id: it.id,
          no: it.source && it.source.no, setId: it.setId || null, reason, why, missingMarks, item: it });
        return;
      }
      items.push(it);
    });
  });
  if (dropped.length) {
    warns.push(`지문 또는 기호를 못 찾은 문항 ${dropped.length}개를 팩에서 뺐어요 —` +
      ` 검수(review.dropped)에 문항과 제외 이유를 남겼습니다.` +
      ` (번호: ${dropped.map((d) => d.no || d.id).join(', ')})`);
  }

  /* 작품 번호가 없는 이해완성 머리말은 소단원명이다. 빈칸이 없던 팩에서 그 이름으로
     개념만 살린다. 문항 지문을 확정한 뒤 붙여 기존 발췌·작품 연결에 영향을 주지 않는다. */
  const recoveredIhae = [];
  if (!works.some((w) => w.blanks.length)) {
    results.filter((r) => r.series === 'ihae').forEach((r, i) => {
      const draft = r.out.work;
      const title = r.out.meta.roundTitle;
      if (draft.title || !title || !draft.blanks.length) return;
      let work = findWork(works, { title });
      if (!work) {
        work = { ...draft, workId: 'w-ihae-' + (i + 1), title, kind: 'handout',
          text: { stanzas: [] }, composition: [], lineNotes: [], blanks: [] };
        works.push(work);
      }
      const offset = work.blanks.length;
      draft.blanks.forEach((b, n) => work.blanks.push({ ...b, id: U.blankId(work.workId, 'ihae', offset + n + 1) }));
      r.out.review.pending = [];
      recoveredIhae.push({ workId: work.workId, title, file: path.basename(r.file), blanks: draft.blanks.length });
    });
    if (recoveredIhae.length) warns.push(`소단원명으로 이해완성 개념을 살린 자료 ${recoveredIhae.length}개 — review.recoveredIhae에서 확인하세요.`);
  }

  /* 한 문맥(text)에 □ 무리가 여럿인 빈칸이 흔하다(개관 '특징' 한 줄에 정답 6~7개).
     학생 화면은 □ 무리 하나에만 입력칸을 뚫으므로, **몇 번째 무리인지**를 적어 주지 않으면
     보이는 칸과 채점할 정답이 어긋난다(실측 요약노트 106개 중 47개). 같은 문맥을 공유하는
     빈칸은 뽑힌 순서가 곧 지면의 왼→오 순서라 그대로 슬롯 번호가 된다.
     **병합보다 먼저 해야 한다** — 합치면서 남기는 변이 문맥도 자기 슬롯을 달고 가야 하기 때문이다. */
  works.forEach((w) => {
    const seen = {};
    (w.blanks || []).forEach((b) => {
      if (b.slot != null) return;
      const groups = (String(b.text || '').match(/□+/g) || []).length;
      if (groups <= 1) { b.slot = 0; return; }
      const k = b.text;
      seen[k] = (seen[k] == null ? -1 : seen[k]) + 1;
      b.slot = seen[k];
    });
  });

  /* 먼저 걸러야 잘못 뚫린 문맥이 병합 과정에서 회전 변이로 남지 않는다. */
  const quarantined = [];
  ({ works, sets, items } = quarantineRecords(works, sets, items, quarantined));
  if (grammarWork && !sets.some((set) => set.works.some((ref) => ref.workId === grammarWorkId))) {
    works = works.filter((w) => w !== grammarWork);
  }
  if (quarantined.length) warns.push(`미확인 글자·빈칸 위치와 연결된 항목 ${quarantined.length}개를 review.quarantined에 옮겼어요.`);

  /* 같은 개념을 가리키는 빈칸을 합친다 — 학습량이 개념 수에 비례하게(§2.2-2) */
  let mergedTotal = 0;
  const mergeLog = [];
  works.forEach((w) => {
    const before = w.blanks.length;
    const r = mergeBlanks(w);
    mergedTotal += r.merged;
    if (r.merged) mergeLog.push({ workId: w.workId, title: w.title, before, after: w.blanks.length, groups: r.log });
  });


  /* ── 팩 조립 ── */
  const pack = {
    meta: {
      packId,
      revision: mockId ? revision : revision ? Number(revision) : null,
      publisher: metaTxt.publisher || (meta.publisher ? `${meta.publisher}(${meta.publisherAuthor})` : ''),
      grade: metaTxt.grade || meta.grade || '',
      semester: metaTxt.semester || meta.semester || '',
      unit: metaTxt.unit || (mockId ? '시험 대비 모의고사' : meta.unit ? `${meta.unit}. ${meta.unitTitle || ''}`.trim() : ''),
      source: {
        provider: '족보닷컴(교육지대㈜)',
        producedAt: meta.madeAt || '',
        contentCode: meta.sourceId || '',
        protectNotice: '콘텐츠산업 진흥법 보호 표시 있음',
      },
    },
    works, sets, items,
  };

  /* ── 보고 ── */
  const blanks = works.reduce((a, w) => a + w.blanks.length, 0);
  const vocab = works.reduce((a, w) => a + (w.vocab || []).length, 0);
  report.push(`팩 id ${packId}`);
  report.push('자료 ' + found.length + '개: ' + found.map((f) => U.SERIES_LABEL[f.series]).join(' · '));
  report.push(`작품 ${works.length} · 지문 세트 ${sets.length} · 저장 문항 ${items.length}`);
  report.push(`개념 단위(빈칸) ${blanks} · 어휘 ${vocab}` +
    (mergedTotal ? ` (같은 개념 ${mergedTotal}개를 합쳐 ${blanks + mergedTotal} → ${blanks}. 나머지 문맥은 회전 변이로 남김)` : ''));
  report.push('메타: ' + [pack.meta.publisher, pack.meta.grade, pack.meta.semester && pack.meta.semester + '학기',
    pack.meta.unit, pack.meta.revision ? pack.meta.revision + ' 개정' : '개정 연도 없음'].filter(Boolean).join(' · '));

  const pending = [];
  results.forEach((r) => {
    (r.out.review && r.out.review.todo || r.out.todo || []).forEach((t) => todo.push(`[${U.SERIES_LABEL[r.series]}] ${t}`));
    (r.out.review && r.out.review.pending || []).forEach((p) => pending.push({ series: r.series, ...p }));
  });
  if (pending.length) {
    report.push(`검수 대기 ${pending.length}건 — 루브릭 미저작 서술형·대조 미달 등. 팩에 넣지 않았습니다.`);
  }
  if (!works.length && !items.length) {
    errors.push('작품 정본이 없어요 — 이해완성 파일이 폴더에 있어야 합니다.');
  } else if (!works.some((w) => w.hasCanon)) {
    warns.push('정본 자료(이해완성/개념완성)가 없어 문항 전용 팩으로 만들었어요 — 정본 자료를 넣으면 개념 학습이 열립니다.');
  }

  const review = {
    packId, pending, skipped, unanchored, reanchored, dropped, quarantined, mergeLog, reconstructedTexts, recoveredIhae,
    files: results.map((r) => ({ file: path.basename(r.file), series: U.SERIES_LABEL[r.series], extractor: r.extractor,
      items: (r.out.items || []).length, pendingItems: ((r.out.review || {}).pending || []).filter((p) => p.kind === 'item').length,
      ...((r.out.review || {}).extraction || {}) })),
    stubWorks: solved.added, inferred: solved.inferred,
    candidates: results.flatMap((r) => ((r.out.review && r.out.review.candidates) || r.out.candidates || [])
      .map((c) => ({ series: r.series, ...c }))),
    report: results.flatMap((r) => ((r.out.review && r.out.review.report) || r.out.report || [])
      .map((x) => `[${U.SERIES_LABEL[r.series]}] ${x}`)),
    todo, warns,
  };
  return { packId, errors, warns, report, todo, pack, review, meta };
}

export function writePack(out, pack, review) {
  const packDir = path.join(out, 'pack'), reviewDir = path.join(out, 'review');
  fs.mkdirSync(path.join(packDir, 'works'), { recursive: true });
  fs.mkdirSync(reviewDir, { recursive: true });
  const files = new Map([['meta.json', pack.meta]]);
  pack.works.forEach((w) => {
    const clean = { ...w }; delete clean._workKey;
    files.set('works/' + w.workId + '.json', { work: clean });
  });
  if (pack.sets.length) files.set('sets.json', { sets: pack.sets });
  if (pack.items.length) files.set('items.json', { items: pack.items });
  /* 재실행에서 줄어든 작품/문항 파일이 남으면 이전 결과까지 다시 검증·배포된다.
     이번 출력에 없는 JSON은 지우지 않고 검수 쪽에 옮겨 수동 수정도 보존한다. */
  const previous = fs.readdirSync(packDir).filter((f) => f.endsWith('.json'))
    .concat(fs.readdirSync(path.join(packDir, 'works')).filter((f) => f.endsWith('.json')).map((f) => 'works/' + f));
  const stale = previous.filter((f) => !files.has(f));
  const archive = fs.mkdtempSync(path.join(reviewDir, 'previous-'));
  stale.forEach((f) => {
    fs.mkdirSync(path.dirname(path.join(archive, f)), { recursive: true });
    fs.renameSync(path.join(packDir, f), path.join(archive, f));
  });
  if (!stale.length) fs.rmdirSync(archive);
  files.forEach((json, file) => fs.writeFileSync(path.join(packDir, file), JSON.stringify(json, null, 1)));
  fs.writeFileSync(path.join(reviewDir, 'review.json'), JSON.stringify({ ...review,
    previousFiles: stale.map((f) => path.relative(reviewDir, path.join(archive, f))) }, null, 1));
}

/* ── CLI ── */
const invokedDirectly = process.argv[1] && /build-pack\.mjs$/.test(process.argv[1]);
if (invokedDirectly) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  const dir = argv.find((a, i) => !a.startsWith('--') && !['--id', '--out'].includes(argv[i - 1]));
  const packId = opt('id'), outDir = opt('out');
  if (!dir || (argv.includes('--id') && (!packId || !outDir))) {
    console.error('사용법: node naesin-ko/extract/build-pack.mjs <자료 폴더> [--out <내보낼 곳>] [--id <팩 id>]\n' +
      '폴더 규칙은 docs/자료-폴더-표준.md 를 보세요.');
    process.exit(1);
  }
  if (!fs.existsSync(dir)) { console.error(`폴더가 없어요: ${dir}`); process.exit(1); }

  const r = buildPack(dir, { packId, spansDir: outDir && path.join(outDir, '_spans') });
  const say = (s) => process.stderr.write(s + '\n');
  say('\n[단원 팩 초안]');
  r.report.forEach((x) => say('  ' + x));
  if (r.warns.length) { say('\n[경고]'); r.warns.forEach((x) => say('  ! ' + x)); }
  if (r.errors.length) {
    say('\n[오류 — 이대로는 못 만듭니다]');
    r.errors.forEach((x) => say('  ✗ ' + x));
    process.exit(2);
  }
  if (r.todo.length) { say('\n[검수에서 할 일]'); r.todo.forEach((x) => say('  · ' + x)); }

  /* 팩과 검수 부속물을 **다른 디렉터리**에 쓴다. pack-validate 는 팩 루트의 *.json 과
     works/ 한 겹만 읽으므로 review/ 는 검증에도 업로드에도 절대 섞이지 않는다. */
  const out = outDir || path.join(dir, '_build');
  const packDir = path.join(out, 'pack'), reviewDir = path.join(out, 'review');
  writePack(out, r.pack, r.review);

  say(`\n팩 초안 → ${packDir}\n검수 부속물 → ${reviewDir}  (팩에 섞이지 않습니다)`);
  say(`\n다음: node naesin-ko/pack-validate.mjs "${packDir}"  → 오류 0이면 관리 웹에 업로드\n`);
}
