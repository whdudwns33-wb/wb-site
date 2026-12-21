#!/usr/bin/env node
'use strict';
/* WB 진로독서 콘텐츠 무결성 테스트 — node reading/content.test.cjs */
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, 'articles.json');
const errors = [];
const warns = [];
const E = (m) => errors.push(m);
const W = (m) => warns.push(m);

const LIMITS = {
  L1: { min: 180, max: 380, vocab: 3, q: 3 },   // 7세~초2 — 짧은 글
  L2: { min: 450, max: 750, vocab: 4, q: 4 },
  L3: { min: 650, max: 1050, vocab: 5, q: 4 },
  L4: { min: 900, max: 1450, vocab: 5, q: 5 },
};
const QTYPES = new Set(['main', 'detail', 'vocab', 'infer', 'critical']);
const CHTYPES = new Set(['main', 'detail', 'vocab', 'infer', 'critical', 'apply']); // 심화 문항
const CATS = new Set(['science', 'society', 'history', 'humanities', 'environment']);
const CAREERS = new Set(['eng','it','med','bio','nat','biz','media','law','edu','art','env','hum']);

function checkLevel(tag, lv, b, isDiag) {
  const lim = LIMITS[lv];
  if (!b.title || typeof b.title !== 'string') E(`${tag}: title 없음`);
  if (!Number.isInteger(b.minutes) || b.minutes < 1) E(`${tag}: minutes 잘못됨`);
  if (!Array.isArray(b.paragraphs) || !b.paragraphs.length) { E(`${tag}: paragraphs 없음`); return; }
  const joined = b.paragraphs.map(p => p.join('')).join('\n');
  const chars = joined.replace(/\n/g, '').length;
  if (!isDiag && (chars < lim.min || chars > lim.max)) W(`${tag}: 글자 수 ${chars} (권장 ${lim.min}~${lim.max})`);
  b.paragraphs.forEach((p, pi) => {
    if (!Array.isArray(p) || !p.length) { E(`${tag}: 문단 ${pi} 형식 오류`); return; }
    p.forEach((seg, si) => {
      if (typeof seg !== 'string' || !seg.length) E(`${tag}: 문단 ${pi} 조각 ${si} 비어 있음`);
    });
    const text = p.join('');
    if (/ {2,}/.test(text)) W(`${tag}: 문단 ${pi} 연속 공백`);
    if (text !== text.trimStart()) W(`${tag}: 문단 ${pi} 앞 공백`);
  });
  if (!Array.isArray(b.vocab)) E(`${tag}: vocab 배열 아님`);
  else {
    if (!isDiag && b.vocab.length < lim.vocab - 1) W(`${tag}: vocab ${b.vocab.length}개 (권장 ${lim.vocab})`);
    b.vocab.forEach((v, vi) => {
      if (!v.word || !v.easy) { E(`${tag}: vocab ${vi} word/easy 누락`); return; }
      const inOneSeg = b.paragraphs.some(p => p.some(seg => seg.includes(v.word)));
      if (!inOneSeg) E(`${tag}: vocab "${v.word}" 가 어떤 조각 안에도 없음`);
        if (v.hanja != null && typeof v.hanja !== 'string') E(`${tag}: vocab "${v.word}" hanja 타입 오류`);
      if (lv === 'L1' && v.hanja) W(`${tag}: L1은 한자 병기 없이 뜻풀이만 (${v.word})`);
    });
    const words = b.vocab.map(v => v.word);
    if (new Set(words).size !== words.length) E(`${tag}: vocab 중복`);
  }
  if (!Array.isArray(b.questions) || !b.questions.length) { E(`${tag}: questions 없음`); return; }
  if (!isDiag && b.questions.length !== lim.q) W(`${tag}: 문항 ${b.questions.length}개 (권장 ${lim.q})`);
  const answerDist = new Set();
  b.questions.forEach((q, qi) => {
    const qt = `${tag} Q${qi + 1}`;
    if (!QTYPES.has(q.type)) E(`${qt}: type "${q.type}" 알 수 없음`);
    if (q.type === 'critical' && lv !== 'L4') W(`${qt}: critical은 L4 전용`);
    if (!q.q) E(`${qt}: 발문 없음`);
    if (!Array.isArray(q.choices) || q.choices.length !== 4) E(`${qt}: 선지 4개 아님`);
    if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer > 3) E(`${qt}: answer 인덱스 오류`);
    else answerDist.add(q.answer);
    if (!q.explain) E(`${qt}: explain 없음`);
    if (!Number.isInteger(q.evidencePara) || q.evidencePara < 0 || q.evidencePara >= b.paragraphs.length)
      E(`${qt}: evidencePara 범위 오류`);
  });
  if (b.questions.length >= 4 && answerDist.size === 1) W(`${tag}: 정답 위치가 모두 같음`);
  /* 심화 문항 (선택 — 신규 지문은 레벨당 2개 권장) */
  if (b.challenge != null) {
    if (!Array.isArray(b.challenge) || !b.challenge.length) E(`${tag}: challenge 형식 오류`);
    else b.challenge.forEach((q, qi) => {
      const qt = `${tag} 심화Q${qi + 1}`;
      if (!CHTYPES.has(q.type)) E(`${qt}: type "${q.type}" 알 수 없음`);
      if (!q.q) E(`${qt}: 발문 없음`);
      if (!Array.isArray(q.choices) || q.choices.length !== 4) E(`${qt}: 선지 4개 아님`);
      if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer > 3) E(`${qt}: answer 인덱스 오류`);
      if (!q.explain) E(`${qt}: explain 없음`);
      if (!Number.isInteger(q.evidencePara) || q.evidencePara < 0 || q.evidencePara >= b.paragraphs.length)
        E(`${qt}: evidencePara 범위 오류`);
    });
  } else if (!isDiag) W(`${tag}: 심화 문항 없음 (신규 지문은 2개 권장)`);
}

let db;
try {
  db = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  console.error('FAIL: articles.json 파싱 불가 —', e.message);
  process.exit(1);
}

if (!Array.isArray(db.articles) || !db.articles.length) E('articles 배열 없음');
if (!db.diagnostics) E('diagnostics 없음');

const ids = new Set();
(db.articles || []).forEach((a) => {
  const tag = a.id || '(no-id)';
  if (!a.id) E('id 없는 article');
  if (ids.has(a.id)) E(`${tag}: id 중복`); ids.add(a.id);
  if (!CATS.has(a.category)) E(`${tag}: category "${a.category}" 알 수 없음`);
  if (!Array.isArray(a.careers) || !a.careers.length) E(`${tag}: careers 없음`);
  else a.careers.forEach(c => { if (!CAREERS.has(c)) E(`${tag}: career "${c}" 알 수 없음`); });
  if (!['published', 'draft'].includes(a.status)) E(`${tag}: status 오류`);
  if (a.issue != null && typeof a.issue !== 'boolean') E(`${tag}: issue는 boolean`);
  if (!Array.isArray(a.sources) || !a.sources.length) E(`${tag}: sources 없음`);
  else a.sources.forEach(s => { if (!/^https:\/\//.test(s.url || '')) E(`${tag}: source URL https 아님`); });
  ['L1', 'L2', 'L3', 'L4'].forEach(lv => {
    if (!a.levels || !a.levels[lv]) {
      if (lv === 'L1') { W(`${tag}: L1(7세~초2) 아직 없음`); return; }   // 저학년 확장 진행 중
      E(`${tag}: ${lv} 없음`); return;
    }
    checkLevel(`${tag}/${lv}`, lv, a.levels[lv], false);
    const b = a.levels[lv];
    if (b.en != null) {
      if (!Array.isArray(b.en) || b.en.length !== b.paragraphs.length)
        E(`${tag}/${lv}: en 배열 길이(${Array.isArray(b.en) ? b.en.length : '없음'})가 문단 수(${b.paragraphs.length})와 다름`);
      else b.en.forEach((p, i) => { if (typeof p !== 'string' || p.trim().length < 10) E(`${tag}/${lv}: en[${i}] 비정상`); });
    }
    if (b.envocab != null) {
      if (!Array.isArray(b.envocab)) E(`${tag}/${lv}: envocab 배열 아님`);
      else {
        const enText = (b.en || []).join('\n');
        const seen = new Set();
        b.envocab.forEach((ev, i) => {
          if (!ev.word || !ev.ko) { E(`${tag}/${lv}: envocab[${i}] word/ko 누락`); return; }
          if (seen.has(ev.word)) E(`${tag}/${lv}: envocab "${ev.word}" 중복`); seen.add(ev.word);
          if (!enText.includes(ev.word)) E(`${tag}/${lv}: envocab "${ev.word}" 영어 본문에 없음`);
        });
      }
    }
  });
  (a.papers || []).forEach((p, i) => {
    if (!p.title || !/^https:\/\//.test(p.url || '')) E(`${tag}: papers[${i}] title/https URL 오류`);
  });
  (a.books || []).forEach((b, i) => {
    if (!b.title || !b.author) E(`${tag}: books[${i}] title/author 누락`);
    if (b.url != null && !/^https:\/\//.test(b.url)) E(`${tag}: books[${i}] url https 아님`);
    if (b.video != null && !/^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(b.video.url || '')) E(`${tag}: books[${i}] video URL 유튜브 아님`);
  });
  (a.videos || []).forEach((v, i) => {
    if (!v.title || !/^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(v.url || '')) E(`${tag}: videos[${i}] title/유튜브 URL 오류`);
  });
  ['L1', 'L2', 'L3', 'L4'].forEach(lv => {
    const b = a.levels && a.levels[lv];
    if (!b || b.enseg == null) return;
    if (!Array.isArray(b.enseg) || b.enseg.length !== (b.en || []).length) {
      E(`${tag}/${lv}: enseg 문단 수 불일치`); return;
    }
    b.enseg.forEach((segs, i) => {
      if (!Array.isArray(segs) || segs.join('') !== b.en[i])
        E(`${tag}/${lv}: enseg[${i}] 조각 이어붙이기가 en 원문과 다름`);
    });
  });
});
['L1', 'L2', 'L3', 'L4'].forEach(lv => {
  if (!db.diagnostics || !db.diagnostics[lv]) {
    if (lv === 'L1') { W('diagnostics L1 아직 없음'); return; }
    E(`diagnostics ${lv} 없음`); return;
  }
  checkLevel(`diag/${lv}`, lv, db.diagnostics[lv], true);
});

/* ── 출처는 그 숫자가 실린 문서를 가리켜야 한다 ─────────────
 * 기관 홈페이지 주소만 달아 두면, 학생이 "출처"를 눌러 확인하려 해도
 * kostat.go.kr 첫 화면이 뜰 뿐 근거를 찾을 수 없다. 새로 쓰는 지문은
 * 보도자료·통계표처럼 그 내용이 실제로 있는 페이지를 링크한다.
 * 아래 목록은 이 규칙을 만들기 전에 쓴 지문들 — 고칠 때마다 빼면 된다. */
const SRC_GRANDFATHER = new Set([
  /* 2026-08-31 전부 실제 근거 문서로 교체 완료 — 목록이 비었으니 이제 모든 지문에 규칙이 적용된다 */
]);
const isIndexPage = (u) => {
  let x; try { x = new URL(u); } catch { return false; }
  const path = x.pathname.replace(/\/$/, '');
  if (path === '' || /^\/(index|main)\.(do|jsp|html?)$/.test(path)) return true;
  if (/(List|list)\.do|listRenew|boardCnts\/list/.test(path + x.search)) return true;
  if (/[?&]menuId=\d+$/.test(x.search) && /index\.do/.test(path)) return true;
  /* 쿼리 없이 press/news/notice/board 로 끝나면 게시판 목록이다.
     kma.go.kr/kma/news/press.jsp 가 이 구멍으로 빠져나가 있었다 —
     학생이 눌러도 그날의 보도자료 목록만 뜨고 근거는 찾을 수 없다. */
  if (/\/(press|news|notice|board|list)\.(do|jsp|html?|php|asp)$/i.test(path) && !x.search) return true;
  return false;
};
/* korea.kr 의 pressReleaseView.do 는 부처 보도자료를 '전재'한다고만 적어 두고
   본문은 싣지 않는다 — 화면에는 제목과 20MB짜리 hwp 내려받기 단추뿐이고,
   본문 문장은 <meta>·JSON-LD 안에만 잘린 채로 들어 있다. 링크 검사는
   200 을 돌려받고 제목 키워드도 맞아서 통과하지만, 학생이 눌러 보면
   근거가 없다. 부처 누리집의 원문 상세 페이지를 대신 링크한다. */
const isAttachmentOnly = (u) => /korea\.kr\/briefing\/pressReleaseView\.do/.test(u);
db.articles.forEach(a => {
  (a.sources || []).forEach(s => {
    if (!isAttachmentOnly(s.url)) return;
    E(`${a.id}: 출처 "${s.title.trim()}" 는 첨부파일만 있는 전재 페이지입니다 — 발표 부처 누리집의 보도자료 원문을 링크하세요\n        ${s.url}`);
  });
});

let oldIndexSrc = 0;
db.articles.forEach(a => {
  (a.sources || []).forEach(s => {
    if (!isIndexPage(s.url)) return;
    if (SRC_GRANDFATHER.has(a.id)) { oldIndexSrc++; return; }
    E(`${a.id}: 출처 "${s.title.trim()}" 가 기관 홈페이지·목록 페이지입니다 — 그 내용이 실린 보도자료·통계 페이지를 링크하세요\n        ${s.url}`);
  });
});

/* ── 두 지문이 같은 지면을 출처로 쓰면 막는다 ─────────────────
 * 2026-12-21(W52)에 「직지심체요절」을 새로 쓰려다, 이미 2026-08-31 에 발행한
 * `jikji-type` 이 **같은 지면**을 출처로 쓰고 있다는 것을 검수자가 잡았다.
 * 주소 문자열은 달랐다 — 기존은 `mobile/kc/view.do?levelId=kc_r200370`,
 * 새 후보는 `front/kc/printViewPopup.do?levelId=kc_r200370` 이다. 같은 지면의
 * 다른 출입구라 **문자열 비교로는 걸리지 않는다**. 그래서 지면을 가리키는
 * 식별자(levelId·nttId·b_seq…)로 맞춘다.
 *
 * 같은 지면을 두 지문이 쓰는 것이 늘 잘못은 아니다(한 보도자료가 두 소재를 담을 수 있다).
 * 그래서 경고가 아니라 **오류**로 두되, 일부러 그렇게 한 짝은 아래 목록에 적어 면제한다.
 * 적지 않고 겹치면 「같은 소재를 두 번 쓰는 중」일 가능성이 훨씬 높다. */
const SAME_SOURCE_OK = new Set([
  /* '지문A|지문B' 꼴로 적는다 (id 를 사전순으로). 지금은 비어 있다. */
]);
const pageKey = (u) => {
  const m = String(u || '').match(/(levelId|nttId|b_seq|bbs_idx|arcId|newsItemId|contents_id|boardId|newsId|b_idx|news_seq)=([A-Za-z0-9_-]+)/gi);
  return m ? m.map((x) => x.toLowerCase()).sort().join('&') : String(u || '').replace(/[?&]$/, '');
};
const byPage = new Map();
db.articles.forEach((a) => {
  (a.sources || []).forEach((s) => {
    const k = pageKey(s.url);
    if (!k) return;
    if (!byPage.has(k)) byPage.set(k, []);
    const seen = byPage.get(k);
    if (!seen.includes(a.id)) seen.push(a.id);
  });
});
for (const [k, who] of byPage) {
  if (who.length < 2) continue;
  const pair = [...who].sort().join('|');
  if (SAME_SOURCE_OK.has(pair)) continue;
  E(`지문 ${who.join(' · ')} 가 같은 지면을 출처로 씁니다 (${k})\n        같은 소재를 두 번 쓰는 것이 아닌지 보고, 일부러라면 content.test.cjs 의 SAME_SOURCE_OK 에 "${pair}" 를 적으세요`);
}
if (oldIndexSrc) W(`규칙 이전 지문 ${SRC_GRANDFATHER.size}편에 홈페이지·목록 출처 ${oldIndexSrc}개 남아 있음 (새 지문에는 금지)`);

/* ── 같은 한자는 어디서나 같은 훈음으로 ─────────────────────
 * 어휘 카드는 지문의 vocab.hanja 문자열을 그대로 보여 주고,
 * 한자 카드(hanja.json)는 그것을 낱글자로 쪼개 모아 보여 준다.
 * 그래서 한 글자를 지문마다 다르게 적어 두면 —「制(마를 제)」와
 *「制(절제할 제)」처럼 — 같은 학생이 두 화면에서 다른 훈을 읽는다.
 * 글자당 훈음은 하나로 고정한다. */
const hanjaRd = new Map();
db.articles.forEach(a => {
  Object.entries(a.levels).forEach(([lv, b]) => {
    (b.vocab || []).forEach(v => {
      if (!v.hanja) return;
      for (const m of v.hanja.matchAll(/(.)\(([^)]+)\)/g)) {
        const [, ch, rd] = m;
        if (!hanjaRd.has(ch)) hanjaRd.set(ch, new Map());
        const seen = hanjaRd.get(ch);
        if (!seen.has(rd)) seen.set(rd, `${a.id}/${lv} ${v.word}`);
      }
    });
  });
});
hanjaRd.forEach((seen, ch) => {
  if (seen.size < 2) return;
  const where = [...seen].map(([rd, at]) => `${ch}(${rd}) — ${at}`).join('\n        ');
  E(`한자 "${ch}" 의 훈음이 지문마다 다릅니다 — 하나로 통일하세요\n        ${where}`);
});

/* ── 끊어 읽기 조각이 너무 길지 않은가 ──
   규격서(docs/의미단위-끊어읽기-규격.md) 2장: 「8어절이 넘으면 거의 항상 두 개로
   쪼갤 자리가 있다」. 넘는 조각은 학생이 한 호흡에 삼켜야 하는 덩어리라
   끊어 읽기의 목적이 무너진다. 2026-09-02 전수 점검에서 133개가 나왔다 —
   8-31에 한꺼번에 쓴 17편이 나머지보다 1.5~2어절 길게 끊겨 있었다.
   2026-09-02에 133개를 하나씩 보고 쪼갰다(reading/long-cuts.json). 이제 0이므로
   경고가 아니라 오류다 — 다시 생기면 커밋 전에 막는다. */
{
  const LONG = 8;
  const byArt = new Map();
  let total = 0;
  db.articles.forEach(a => {
    Object.entries(a.levels || {}).forEach(([lv, b]) => {
      (b.paragraphs || []).forEach(p => {
        if (!Array.isArray(p)) return;
        p.forEach(seg => {
          const n = (seg.match(/\S+\s*/g) || []).length;
          if (n <= LONG) return;
          total += 1;
          const k = `${a.id}/${lv}`;
          byArt.set(k, (byArt.get(k) || 0) + 1);
        });
      });
    });
  });
  if (total) {
    const worst = [...byArt].sort((x, y) => y[1] - x[1]).slice(0, 8)
      .map(([k, n]) => `${k} ${n}개`).join(' · ');
    E(`${LONG}어절이 넘는 끊어 읽기 조각 ${total}개 — 규격서 2장은 쪼개라고 합니다.`
      + `\n        학생이 한 호흡에 삼켜야 하는 덩어리라 끊어 읽기의 목적이 무너집니다.`
      + `\n        많은 순: ${worst}`
      + `\n        고치려면: node reading/fix-long.mjs 로 자리를 보고, reading/long-cuts.json 에 적은 뒤 --write`);
  }
}

/* ── 새 지문은 조각 길이 규격을 지킨다 ──
   규격서 2장의 눈금(L1 3.3 · L2 3.7 · L3 4.1 · L4 4.5 어절)이다.
   기존 35편은 규격이 생기기 전에 쓴 것이라 chunk-baseline.json 으로 빼 준다 —
   17편을 다시 끊으려면 경계 2,000개를 건드려야 해서, 새로 쓰는 글부터 맞추기로 했다.

   허용 폭이 ±0.8 인 이유: `node reading/chunk.mjs --band L3 "문단"` 이 내놓는 초안은
   규격에서 ±0.4 안쪽이다. 초안을 받아 손질하면 ±0.4 의 여유가 더 있는 셈이라
   자연히 통과한다. 손으로만 끊으면 걸릴 수 있는데, 그때는 도구를 먼저 돌리면 된다. */
{
  const SPEC = { L1: 3.3, L2: 3.7, L3: 4.1, L4: 4.5 };
  const TOL = 0.8;
  const baseline = new Set(
    JSON.parse(fs.readFileSync(path.join(__dirname, 'chunk-baseline.json'), 'utf8'))['지문']);
  db.articles.forEach(a => {
    if (baseline.has(a.id)) return;
    Object.entries(a.levels || {}).forEach(([lv, b]) => {
      const target = SPEC[lv];
      if (target == null) return;
      const lens = [];
      (b.paragraphs || []).forEach(p => {
        if (Array.isArray(p)) p.forEach(seg => lens.push((seg.match(/\S+\s*/g) || []).length));
      });
      if (lens.length < 5) return;                  /* 너무 적으면 평균이 흔들린다 */
      const mean = lens.reduce((x, y) => x + y, 0) / lens.length;
      const off = mean - target;
      if (Math.abs(off) <= TOL) return;
      E(`${a.id}/${lv}: 끊어 읽기 조각이 평균 ${mean.toFixed(2)}어절 — 규격은 ${target} ± ${TOL} 입니다`
        + ` (${off > 0 ? '너무 큼' : '너무 잘음'}, 조각 ${lens.length}개)`
        + `\n        node reading/chunk.mjs --band ${lv} "문단" 으로 초안을 받아 손질하면 대개 맞습니다`);
    });
  });
}

warns.forEach(w => console.log('WARN:', w));
if (errors.length) {
  errors.forEach(e => console.error('ERROR:', e));
  console.error(`\nFAIL — 오류 ${errors.length}건, 경고 ${warns.length}건`);
  process.exit(1);
}
console.log(`OK — 지문 ${db.articles.length}편 × 3레벨 + 진단 3편, 경고 ${warns.length}건`);
