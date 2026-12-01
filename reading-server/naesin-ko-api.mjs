'use strict';
/* WB 국어브레인 — /api/naesin-ko/* 라우트 (server.mjs·worker.mjs 공용)
   격리 원칙: 라우트는 /api/naesin-ko/* 아래, 데이터는 국어 전용 저장소
   (워커: naesinko: 접두 KV 키, 로컬: db.naesinKo)만 쓴다.
   인증은 호스트(진로독서)의 토큰 검증 결과(who)를 그대로 받는다 —
   학생은 연동 한 번으로 네 앱(진로독서·워드브레인·내신브레인·국어브레인)을 쓴다.

   기획서(docs/국어내신-학습웹앱-기획서-v1.md) §9.2·§10:
   - 팩(구매 또는 자체 제작 콘텐츠)은 KV에만 존재한다 — 정적 자산·git 어디에도 없다.
   - who가 없으면 무조건 401. 인증 없이는 콘텐츠가 한 글자도 나가지 않는다.
   - Cache-Control: no-store 는 호스트의 json() 헬퍼가 모든 /api/* 응답에 붙인다.

   영어 앱과 다른 점(§8 저장 예산): 학생 기록을 state 하나에 다 넣지 않는다.
   - state    : SRS 상태 + 일별 롤업만 (256KB)
   - summary  : 관리 overview 전용 요약 (overview는 이것만 읽는다 — state 전체를 안 읽는다)
   - review   : 서술형 제출·판정·확정 (문항별 레코드, 답안 원문이 여기 산다)
   - overlay  : 학교 강조점·정답 덮어쓰기 (시험 scope 단위, 강사 작성물) */

/* 오답노트에서 발문 원문을 떼어 낸다.
   앱은 2026-10-11 부터 좌표만 적지만, 서비스 워커에 옛 버전이 남은 태블릿이 한동안 계속
   발문을 올려 보낸다 — 그러면 라이선스 자료가 KV `naesinko:state:*` 와 야간 백업에 눕는다.
   금고(원장 PC) 결정의 전제는 "자료는 라이선스 칸에만 있다"이므로 서버에서 한 번 더 막는다.
   쓸 때도 읽을 때도 건다 — 이미 들어 있는 기록을 다시 내보내지 않기 위해서다.
   돌려주는 값은 지운(또는 셈한) 개수다.
   `countOnly` 는 **고치지 않고 세기만** 한다 — 저장 어댑터가 저장된 객체를 그대로 돌려주는
   호스트(로컬 서버의 파일 어댑터·테스트 메모리 어댑터)가 있어서, 세어 보기만 하려다
   실제로 지워 버리는 일이 생긴다. 워커(KV)는 매번 새로 파싱해 티가 안 나는 차이다. */
export const scrubWrongLabels = (state, opts) => {
  const countOnly = !!(opts && opts.countOnly);
  const packs = (state && typeof state === 'object' && state.packs) || {};
  let n = 0;
  for (const id of Object.keys(packs)) {
    const w = packs[id] && packs[id].wrong;
    if (!w || typeof w !== 'object') continue;
    for (const k of Object.keys(w)) {
      if (!w[k] || typeof w[k] !== 'object' || !('label' in w[k])) continue;
      if (!countOnly) delete w[k].label;
      n += 1;
    }
  }
  return n;
};

const STATE_MAX_BYTES = 262_144;    // 학생 SRS 기록 1건 최대 (256KB)
const SUMMARY_MAX_BYTES = 8_192;    // 관리 화면 요약 1건 최대 (8KB)
const REVIEW_MAX_BYTES = 16_384;    // 서술형 제출 1건 최대 (16KB)
const OVERLAY_MAX_BYTES = 262_144;  // 학교 오버레이 1건 최대
const PACK_MAX_BYTES = 4_194_304;   // 팩 1건 최대 (4MB)
const PENDING_MAX_BYTES = 1_048_576; // 검수 대기 목록 1팩 최대 (1MB) — 팩에 안 들어가는 초안이라 따로 산다
const REVIEW_LIST_MAX = 300;        // 학생 1명이 쌓아 두는 서술형 제출 상한
const PACK_ID_RE = /^[A-Za-z0-9-]{3,60}$/;
const CODE_RE = /^[A-Za-z0-9-]{3,20}$/;
const ITEM_ID_RE = /^[A-Za-z0-9_-]{1,60}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EXAM_PACKS_MAX = 20;
const VERDICTS = ['pass', 'hold', 'fail'];

const nowIso = () => new Date().toISOString();

/* 이 학생에게 배정된 팩 id 들 — 내 것 → 반 공통(default) 순서는 /exam 라우트와 같아야 한다.
   두 곳이 어긋나면 학생 화면에는 범위로 보이는 단원을 서버가 403 으로 막는 상태가 된다. */
/* 몸통 상한 — 워커가 req.json() 으로 다 읽기 전에 content-length 로 거른다.
   형제 앱(naesinBodyLimit)과 같은 모양이고 값만 국어 라우트에 맞춘다: 팩·검수 목록은 크고
   나머지(학생 기록·서술형 제출·오버레이)는 작다. 이 분기에만 가드가 없었다. */
const KO_BIG_BODY_PATHS = ['/api/naesin-ko/admin/pack', '/api/naesin-ko/admin/rubric', '/api/naesin-ko/admin/pending'];
export const naesinKoBodyLimit = (p) => (KO_BIG_BODY_PATHS.includes(p) ? 4_500_000 : 300_000);

const examPackIds = async (store, code) => {
  const rec = (await store.getExam(code)) || (await store.getExam('default'));
  return (rec && Array.isArray(rec.packIds)) ? rec.packIds : [];
};
/* ── 서버가 지키는 짧은 목록 ──
   전체 검증은 관리 웹이 `naesin-ko/pack-check.js` 로 한다(규칙은 거기 하나다). 서버는 그 모듈을
   못 부른다 — 이 파일은 Cloudflare Worker 와 공용이라 node:module·createRequire 를 쓸 수 없고,
   같은 규칙을 두 곳에 옮겨 적으면 반드시 갈라진다. 그래서 서버는 **적게** 지킨다:
   화면을 거치지 않고 API 를 직접 불러도 **학생에게 닿는 순간 망가지는 것**만 막는다.
   목록을 늘리고 싶으면 먼저 물어라 — 이건 검증기의 사본이 아니라 마지막 방어선이다. */
const packBlockers = (pack) => {
  const out = [];
  const items = (pack && pack.items) || [];
  const seen = new Set();
  items.forEach((it, i) => {
    const at = 'items[' + i + ']' + (it && it.id ? '(' + it.id + ')' : '');
    if (!it || typeof it !== 'object') { out.push(at + ' 문항이 객체가 아니에요.'); return; }
    if (it.id) {
      if (seen.has(it.id)) out.push(at + ' 문항 id가 겹쳐요 — 학생 기록이 한 칸에 섞입니다.');
      seen.add(it.id);
    }
    /* 서술형은 루브릭이 채점의 전부다. 비어 있으면 학생이 무엇을 써도 통과가 안 나와
       사다리 5단계가 끝나지 않는다(§4.1·§7[3]) — 조용한 미완성이라 더 위험하다. */
    if (it.format === 'essay') {
      const rubric = it.rubric || [];
      if (!rubric.length) { out.push(at + ' 서술형인데 rubric이 없어요 — 검수에서 저작해야 합니다(§7[3]).'); return; }
      rubric.forEach((r, k) => {
        if (!r || !String(r.element || '').trim() || !((r.keywords || []).length)) {
          out.push(at + '.rubric[' + k + '] element·keywords가 둘 다 있어야 해요.');
        }
      });
    }
  });
  return out;
};

/* 새 팩이 지금 팩에 있던 것을 잃어버리는가 — works·sets·items 의 id 집합으로 본다 */
const idsOf = (pack, key) => ((pack && pack[key]) || []).map((x) => x && (x.id || x.workId || x.setId)).filter(Boolean);
const missingIds = (curPack, nextPack) => ['works', 'sets', 'items'].flatMap((k) => {
  const have = new Set(idsOf(nextPack, k));
  return idsOf(curPack, k).filter((x) => !have.has(x)).map((x) => k + ':' + x);
});
const size = (o) => JSON.stringify(o).length;

/* 기록은 값을 바꾸거나 줄이지 않는다. 모르는 본문 필드는 빼고, 알려진 필드가 깨졌으면
   저장 전체를 거절한다 — 일부 진도만 남긴 채 성공했다고 답하면 원본을 잃는다. */
const koObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const koValue = (test) => (v) => {
  if (!test(v)) throw new TypeError('국어 학습 기록 형식 오류');
  return v;
};
const koNumber = koValue((v) => Number.isFinite(v) && v >= 0);
const koCount = koValue((v) => Number.isInteger(v) && v >= 0);
const koBool = koValue((v) => typeof v === 'boolean');
const koString = koValue((v) => typeof v === 'string');
const koDate = koValue((v) => typeof v === 'string' && DATE_RE.test(v));
const koEnum = (values) => koValue((v) => values.includes(v));
const koNullable = (check) => (v) => v === null ? null : check(v);
const koList = (check) => (v) => {
  if (!Array.isArray(v)) throw new TypeError('국어 학습 기록 형식 오류');
  return v.map(check);
};
const koFields = (checks) => (v) => {
  if (!koObject(v)) throw new TypeError('국어 학습 기록 형식 오류');
  return Object.fromEntries(Object.entries(checks).filter(([k]) => Object.hasOwn(v, k))
    .map(([k, check]) => [k, check(v[k])]));
};
const koMap = (check, validKey = (k) => k.length > 0 && k !== '__proto__') => (v) => {
  if (!koObject(v)) throw new TypeError('국어 학습 기록 형식 오류');
  return Object.fromEntries(Object.entries(v).map(([k, x]) => {
    if (!validKey(k)) throw new TypeError('국어 학습 좌표 형식 오류');
    return [k, check(x)];
  }));
};
const koMastery = koFields({
  id: koString, kind: koEnum(['vocab', 'blank', 'work']), reached: koBool,
  reachedAt: koNullable(koNumber), relearnCount: koCount, lastCriterionDate: koNullable(koDate),
  step: koCount, due: koNumber, streak: koCount, wrong: koCount, lapses: koCount,
  needsRecheck: koBool, overconfident: koCount, last: koNullable(koNumber),
  stage: koValue((v) => Number.isInteger(v) && v >= 1 && v <= 5),
  applyRight: koCount, applyTotal: koCount, essayDone: koBool, wrongClearDates: koList(koDate),
});
const koWrong = koFields({
  key: koString, n: koCount, cleared: koBool, dates: koList(koDate),
  workId: koNullable(koString), kind: koNullable(koString), mark: koNullable(koString),
  no: koNullable(koValue((v) => typeof v === 'string' || Number.isFinite(v))),
});
const koPackState = koFields({
  states: koMap(koMastery, (k) => /^(v|b|w)-./s.test(k)), wrong: koMap(koWrong),
  essays: koMap(koFields({ verdict: koEnum(VERDICTS), score: koNumber, total: koNumber, at: koNumber })),
  dump: koList(koFields({ workId: koString, at: koNumber, present: koCount, total: koCount })),
  log: koList(koFields({ workId: koString, at: koNumber, kind: koEnum(['paper']),
    coverage: koValue((v) => Number.isFinite(v) && v >= 0 && v <= 1) })),
  diagDone: koBool, mistakes: koFields({ negative: koCount, bogi: koCount, concept: koCount, guess: koCount }),
});
const koStateFields = koFields({ v: koEnum([1]), packs: koMap(koPackState, (k) => PACK_ID_RE.test(k)), savedAt: koNumber });
export function normalizeKoState(state) {
  const out = koStateFields(state);
  if (out.v !== 1 || !out.packs) throw new TypeError('국어 학습 기록 버전·팩 형식 오류');
  return out;
}

/* 별도 요약 키도 같은 저장 경계다. 숫자 칸에 학생 입력 HTML이 들어가면 관리 표에 꽂힌다. */
const KO_AXES = ['read', 'blank', 'vocab', 'apply', 'restore', 'essay'];
const koPercent = koValue((v) => Number.isFinite(v) && v >= 0 && v <= 100);
const koReady = koFields({
  score: koPercent, grade: koFields({ key: koEnum(['ready', 'ontrack', 'building', 'start']), label: koString }),
  weak: koNullable(koEnum(KO_AXES)), axes: koFields(Object.fromEntries(KO_AXES.map((k) => [k, koPercent]))),
  alert: koNullable(koFields({ level: koEnum(['risk', 'watch']), why: koString })),
  pace: koNullable(koFields({ dday: koValue(Number.isInteger), minDays: koCount,
    rotations: koCount, perDay: koCount, onTrack: koBool })), untouched: koCount,
});
export const normalizeKoSummary = koFields({
  packId: koNullable(koValue((v) => typeof v === 'string' && PACK_ID_RE.test(v))),
  works: koCount, complete: koCount, restored: koCount, applied: koCount,
  byStage: koFields({ 1: koCount, 2: koCount, 3: koCount, 4: koCount, 5: koCount }),
  vocabReached: koCount, vocabStable: koCount, vocabTotal: koCount,
  blankReached: koCount, blankStable: koCount, blankTotal: koCount,
  wrongOpen: koCount, essayPass: koCount, essayHold: koCount, ready: koNullable(koReady),
  lastAt: koValue((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v))),
});

/* 성취도 대시보드 한 줄.
   영어 앱과 같은 원칙: 서버는 학습 기록 속을 해석하지 않는다. 클라이언트가
   summary를 따로 올리고 서버는 허용 필드만 내보낸다. 국어는 요약을 state에서
   분리해 별도 키에 두었으므로(§8 저장 예산) overview가 state를 읽지 않는다 —
   반 15명 조회에 256KB × 15를 읽던 비용이 사라진다. */
export function naesinKoSummary(code, stu, sumRec) {
  const row = {
    code,
    name: (stu && stu.name) || '',
    cls: (stu && stu.cls) || '',
    linked: !!sumRec,
    lastActive: sumRec ? sumRec.updatedAt : null,
  };
  const s = sumRec && sumRec.summary;
  if (s) {
    try { row.summary = normalizeKoSummary(s); } catch { /* 깨진 옛 요약은 관리 표에 꽂지 않는다. */ }
  }
  return row;
}

/* ── 라우터 ──
   ctx = { path, method, who, query, getBody, store }
   store: getPack/putPack, getPackIds/putPackIds, getPending/putPending, getState/putState,
          getSummary/putSummary/listSummaryCodes,
          getReviews/putReviews, getOverlay/putOverlay,
          getExam/putExam, getTask/putTask, getStudent
   반환: { status, body } */
export async function handleNaesinKo(ctx) {
  const { path: p, method, who, store } = ctx;
  const j = (status, body) => ({ status, body });
  if (!who) return j(401, { error: '로그인이 필요합니다.' });

  /* 호스트마다 JSON 파싱 실패의 모양이 다르다(로컬 reject, 워커 throw) — 여기서 400으로 통일 */
  const body = async () => {
    try { return await ctx.getBody(); } catch (e) { if (e && e.status === 413) throw e; return null; }
  };

  /* ── 학생 (관리자 토큰도 통과) ── */

  /* 팩 서빙 — 인증 없이는 아무것도 나가지 않는다(§10-4).
     학생은 **자기 시험 범위에 배정된 팩만** 받는다. 인증만으로 열어 두면 팩 id 하나로 남의 범위가
     나가는데, id 가 `2022-cheonjae-nomisuk-m2-1-U1` 같은 교과서 좌표라 추측이 된다.
     영어 팩(naesin-api.mjs)에는 이 게이트가 있고 국어에만 없었다 — 같은 규칙으로 맞춘다.
     관리자는 통과한다: 검수 화면·루브릭 저작이 방금 올린 팩을 같은 라우트로 되읽는다. */
  if (p === '/api/naesin-ko/pack' && method === 'GET') {
    const id = String((ctx.query && ctx.query.get('id')) || '').trim();
    if (!PACK_ID_RE.test(id)) return j(400, { error: '팩 id가 필요해요.' });
    if (!who.admin) {
      const allowed = await examPackIds(store, who.code);
      if (!allowed.includes(id)) return j(403, { error: '배정되지 않은 단원이에요.' });
    }
    const rec = await store.getPack(id);
    if (!rec) return j(404, { error: '팩을 찾을 수 없어요.' });
    return j(200, { pack: rec.pack, updatedAt: rec.updatedAt || null });
  }

  if (p === '/api/naesin-ko/state' && method === 'GET' && !who.admin) {
    const rec = await store.getState(who.code);
    /* 출력 복사만 거른다 — GET이 파일 어댑터의 저장 원본을 바꾸면 안 된다. */
    try {
      return j(200, { state: rec ? normalizeKoState(rec.state) : {}, updatedAt: rec ? rec.updatedAt : null });
    } catch {
      return j(409, { error: '서버 백업의 학습 기록 형식을 확인해 주세요. 기기의 기록은 그대로 두세요.' });
    }
  }
  if (p === '/api/naesin-ko/state' && method === 'PUT' && !who.admin) {
    const b = await body();
    if (!b) return j(400, { error: '올바른 JSON이 아니에요.' });
    let state, summary;
    try {
      state = normalizeKoState(b.state);
      if (b.summary != null) summary = normalizeKoSummary(b.summary);
    } catch {
      return j(400, { error: '학습 기록 형식이 맞지 않아 저장하지 않았어요. 기기의 기록을 지우지 말고 선생님께 알려 주세요.' });
    }
    /* 상한보다 먼저 본문을 뺀다 — 옛 기기의 정당한 진도는 계속 저장할 수 있게. */
    const rec = { state, updatedAt: nowIso() };
    /* 상한을 넘으면 조용히 실패하지 않고 413으로 알린다 — 학생 화면이 경고를 띄운다.
       서술형 답안은 여기 오지 않는다(/review로 간다) — state가 부푸는 주범이었다. */
    if (new TextEncoder().encode(JSON.stringify(rec)).length > STATE_MAX_BYTES) return j(413, { error: '학습 기록이 너무 커서 저장할 수 없어요. 선생님께 알려 주세요.' });
    const srec = summary ? { summary, updatedAt: rec.updatedAt } : null;
    if (srec && new TextEncoder().encode(JSON.stringify(srec)).length > SUMMARY_MAX_BYTES) return j(413, { error: '학습 요약이 너무 커서 저장할 수 없어요. 선생님께 알려 주세요.' });
    await store.putState(who.code, rec);

    /* 요약은 같은 요청에서 별도 키로 함께 저장한다 — 관리 화면이 state를 안 읽게 하려면
       요약이 항상 최신이어야 하고, 왕복을 두 번 하면 어긋날 틈이 생긴다. */
    if (srec) await store.putSummary(who.code, srec);
    return j(200, { ok: true, updatedAt: rec.updatedAt });
  }

  /* 시험 설정 — 내 것 → 반 공통(default) → 빈 값. 빈 값도 200이다(시험 없는 평시). */
  if (p === '/api/naesin-ko/exam' && method === 'GET' && !who.admin) {
    const mine = await store.getExam(who.code);
    if (mine) return j(200, { exam: mine, scope: 'student' });
    const def = await store.getExam('default');
    if (def) return j(200, { exam: def, scope: 'default' });
    return j(200, { exam: {}, scope: null });
  }

  /* 오늘 수업 과제 — 강사가 배정한 반 공통 세트(수업 모드) */
  if (p === '/api/naesin-ko/task' && method === 'GET' && !who.admin) {
    const rec = await store.getTask('default');
    return j(200, { task: rec || {}, scope: rec ? 'default' : null });
  }

  /* 학교 오버레이 — 학교 선생님이 강조한 해석이 정본을 덮어쓴다(§3, §14-1).
     시험 설정과 같은 폴백을 쓴다: 내 것 → 반 공통. */
  if (p === '/api/naesin-ko/overlay' && method === 'GET' && !who.admin) {
    const mine = await store.getOverlay(who.code);
    if (mine) return j(200, { overlay: mine, scope: 'student' });
    const def = await store.getOverlay('default');
    if (def) return j(200, { overlay: def, scope: 'default' });
    return j(200, { overlay: {}, scope: null });
  }

  /* 서술형 제출·조회 — 답안 원문은 state가 아니라 여기 산다(§8 저장 예산). */
  if (p === '/api/naesin-ko/review' && method === 'GET' && !who.admin) {
    const rec = await store.getReviews(who.code);
    return j(200, { reviews: (rec && rec.reviews) || [], updatedAt: rec ? rec.updatedAt : null });
  }
  if (p === '/api/naesin-ko/review' && method === 'POST' && !who.admin) {
    const b = await body();
    if (!b) return j(400, { error: '올바른 JSON이 아니에요.' });
    const r = b.review;
    if (!r || typeof r !== 'object') return j(400, { error: 'review 필요' });
    const itemId = String(r.itemId || '').trim();
    if (!ITEM_ID_RE.test(itemId)) return j(400, { error: 'itemId 형식 오류' });
    const packId = String(r.packId || '').trim();
    if (!PACK_ID_RE.test(packId)) return j(400, { error: 'packId 형식 오류' });
    const entry = {
      itemId, packId,
      answer: String(r.answer || '').slice(0, 2000),
      rule: r.rule && typeof r.rule === 'object' ? r.rule : null,   // 1층 규칙 판정 결과
      verdict: VERDICTS.includes(r.verdict) ? r.verdict : 'hold',
      submittedAt: nowIso(),
      teacher: null,   // 강사 확정 전 — 확정은 관리 라우트가 채운다
    };
    if (size(entry) > REVIEW_MAX_BYTES) return j(413, { error: '답안이 너무 길어요.' });
    const rec = (await store.getReviews(who.code)) || { reviews: [] };
    /* 같은 문항 재제출은 덮어쓴다 — 오답노트가 아니라 '현재 답안'이 필요한 화면이다 */
    const list = rec.reviews.filter((x) => x.itemId !== itemId);
    list.push(entry);
    const next = { reviews: list.slice(-REVIEW_LIST_MAX), updatedAt: nowIso() };
    await store.putReviews(who.code, next);
    return j(200, { ok: true, updatedAt: next.updatedAt });
  }

  /* ── 관리자 (원장·강사 — 관리 PIN 토큰) ── */
  if (!who.admin) return j(403, { error: '권한이 없습니다.' });

  /* 팩 업로드 — 구조 검증은 업로드 도구·검수 화면(pack-check.js) 몫이고,
     서버는 id 일치와 크기만 지킨다. */
  if (p === '/api/naesin-ko/admin/pack' && method === 'POST') {
    const b = await body();
    if (!b) return j(400, { error: '올바른 JSON이 아니에요.' });
    const id = String(b.id || '').trim();
    if (!PACK_ID_RE.test(id)) return j(400, { error: '팩 id는 영문/숫자/하이픈 3~60자' });
    const pack = b.pack;
    if (!pack || typeof pack !== 'object' || Array.isArray(pack)) return j(400, { error: 'pack 필요' });
    /* id와 pack.packId가 다르면 거절 — 다른 팩을 덮어쓰는 사고의 마지막 방어선 */
    if (pack.packId !== id) return j(400, { error: 'pack.packId가 id와 달라요.' });
    if (size(pack) > PACK_MAX_BYTES) return j(413, { error: '팩이 너무 커요 (4MB 이내).' });
    const bad = packBlockers(pack);
    if (bad.length) return j(400, { error: '배포를 막는 문항이 있어요: ' + bad[0], blockers: bad.slice(0, 5) });
    const rec = { pack, updatedAt: nowIso() };
    await store.putPack(id, rec);
    const ids = (await store.getPackIds()) || [];
    if (!ids.includes(id)) { ids.push(id); await store.putPackIds(ids); }
    return j(200, { ok: true, id, updatedAt: rec.updatedAt });
  }
  if (p === '/api/naesin-ko/admin/packs' && method === 'GET') {
    return j(200, { packs: (await store.getPackIds()) || [], time: nowIso() });
  }

  /* ── 검수 대기 목록 ──
     추출기가 팩에 못 넣은 것들(루브릭 없는 서술형이 대부분)이 여기 산다. **팩과 다른 키**다 —
     같이 두면 학생에게 배달되고, 학생 화면에 뜨면 안 되는 초안이기 때문이다(§7[3] 검수 게이트).
     관리 화면이 루브릭을 저작해 팩으로 옮기면 여기서 빠진다. */
  if (p === '/api/naesin-ko/admin/pending' && method === 'POST') {
    const b = await body();
    if (!b) return j(400, { error: '올바른 JSON이 아니에요.' });
    const id = String(b.id || '').trim();
    if (!PACK_ID_RE.test(id)) return j(400, { error: '팩 id는 영문/숫자/하이픈 3~60자' });
    if (!Array.isArray(b.pending)) return j(400, { error: 'pending 배열이 필요해요.' });
    if (size(b.pending) > PENDING_MAX_BYTES) return j(413, { error: '검수 목록이 너무 커요 (1MB 이내).' });
    const rec = { pending: b.pending, updatedAt: nowIso() };
    await store.putPending(id, rec);
    return j(200, { ok: true, id, count: b.pending.length, updatedAt: rec.updatedAt });
  }
  if (p === '/api/naesin-ko/admin/pending' && method === 'GET') {
    const id = String((ctx.query && ctx.query.get('id')) || '').trim();
    if (!PACK_ID_RE.test(id)) return j(400, { error: '팩 id가 필요해요.' });
    const rec = await store.getPending(id);
    return j(200, { pending: (rec && rec.pending) || [], updatedAt: (rec && rec.updatedAt) || null });
  }

  /* ── 루브릭 저작 결과 반영 (팩 추가 + 대기 목록에서 제거를 한 요청으로) ──
     이 둘을 클라이언트가 두 번 나눠 부르면 반드시 어긋난다. 실측한 어긋남 셋:
     ① 팩 저장 성공 + 대기 저장 실패 → 문항이 양쪽에 다 있거나 양쪽에 다 없다
     ② 두 사람이 같이 저작 → 나중 저장이 앞 사람 문항을 통째로 덮는다(둘 다 '넣었어요'라고 뜬다)
     ③ 화면이 서술형만 걸러 놓고 그 배열을 목록 전체로 올린다 → kind:'set' 같은 다른 검수 레코드가 사라진다
     그래서 **대기 목록에서 무엇을 뺄지는 서버가 id 로 정한다.** 화면은 배열을 보내지 않는다.
     packUpdatedAt 은 낙관적 잠금이다 — 불러온 뒤 팩이 바뀌었으면 쓰지 않고 409로 돌려보낸다. */
  if (p === '/api/naesin-ko/admin/rubric' && method === 'POST') {
    const b = await body();
    if (!b) return j(400, { error: '올바른 JSON이 아니에요.' });
    const id = String(b.id || '').trim();
    if (!PACK_ID_RE.test(id)) return j(400, { error: '팩 id는 영문/숫자/하이픈 3~60자' });
    const doneItemId = String(b.doneItemId || '').trim();
    if (!ITEM_ID_RE.test(doneItemId)) return j(400, { error: '옮긴 문항 id가 필요해요.' });
    const cur = await store.getPack(id);
    if (!cur) return j(404, { error: '없는 팩이에요.' });
    let rec = cur;
    if (b.pack !== undefined) {
      const pack = b.pack;
      if (!pack || typeof pack !== 'object' || Array.isArray(pack)) return j(400, { error: 'pack 필요' });
      if (pack.packId !== id) return j(400, { error: 'pack.packId가 id와 달라요.' });
      if (size(pack) > PACK_MAX_BYTES) return j(413, { error: '팩이 너무 커요 (4MB 이내).' });
      /* 낙관적 잠금 — 시각 대신 **무엇이 사라지는가**로 본다. 저작 화면은 불러온 팩에 문항을
         더해서 통째로 보내므로, 그 사이 남이 넣은 것이 스냅샷에 없으면 이 저장이 그걸 지운다.
         updatedAt 비교는 같은 밀리초에 두 번 저장되면 못 잡는다 — 사라지는 id 를 직접 센다. */
      const lost = missingIds(cur.pack, pack);
      if (lost.length) {
        return j(409, { error: '불러온 뒤 팩이 바뀌었어요 — 다시 불러오고 저작하세요.', lost: lost.slice(0, 5) });
      }
      const bad = packBlockers(pack);
      if (bad.length) return j(400, { error: '배포를 막는 문항이 있어요: ' + bad[0], blockers: bad.slice(0, 5) });
      rec = { pack, updatedAt: nowIso() };
    }
    /* 팩에 없는 문항을 대기 목록에서 빼지 않는다 — 그게 '양쪽 어디에도 없는' 상태를 만드는 길이다.
       pack 을 안 보낸 요청(이미 팩에 든 문항의 뒷정리)도 같은 검사를 지나야 한다. */
    const inPack = (rec.pack.items || []).some((x) => x && x.id === doneItemId);
    if (!inPack) return j(400, { error: '그 문항이 팩에 없어요 — 대기 목록에서 빼지 않았습니다.' });
    if (b.pack !== undefined) {
      await store.putPack(id, rec);
      const ids = (await store.getPackIds()) || [];
      if (!ids.includes(id)) { ids.push(id); await store.putPackIds(ids); }
    }
    const pend = await store.getPending(id);
    const before = (pend && pend.pending) || [];
    /* 서술형만이 아니라 모든 kind 를 훑어 id 로 지운다 — 나머지는 손대지 않는다 */
    const after = before.filter((x) => !(x && x.item && x.item.id === doneItemId));
    const prec = { pending: after, updatedAt: nowIso() };
    if (after.length !== before.length) await store.putPending(id, prec);
    return j(200, { ok: true, id, updatedAt: rec.updatedAt,
      removed: before.length - after.length, pending: after.length });
  }

  /* 시험 배정 — scope가 'default'면 반 공통, 학생 코드면 그 학생만.
     profile(문항 수·서술형 배점)은 학교알리미 평가계획에서 옮겨 적는 값이고,
     플래너가 서술형 착수일을 앞당기는 데 쓴다(§3, §5.4). */
  if (p === '/api/naesin-ko/admin/exam' && method === 'POST') {
    const b = await body();
    if (!b) return j(400, { error: '올바른 JSON이 아니에요.' });
    const scope = String(b.scope || '').trim();
    if (scope !== 'default' && !CODE_RE.test(scope)) return j(400, { error: "scope는 'default' 또는 학생 코드" });
    if (scope !== 'default' && !(await store.getStudent(scope))) return j(404, { error: '등록되지 않은 학생 코드예요.' });
    const examDate = String(b.examDate || '').trim();
    if (!DATE_RE.test(examDate)) return j(400, { error: 'examDate는 YYYY-MM-DD' });
    const packIds = Array.isArray(b.packIds) ? b.packIds.map((x) => String(x || '').trim()) : [];
    if (!packIds.length || packIds.length > EXAM_PACKS_MAX) return j(400, { error: `packIds 필요 (1~${EXAM_PACKS_MAX}개)` });
    for (const pid of packIds) {
      if (!PACK_ID_RE.test(pid)) return j(400, { error: '팩 id 형식 오류: ' + pid.slice(0, 60) });
      if (!(await store.getPack(pid))) return j(400, { error: '없는 팩이에요: ' + pid });
    }
    const rec = { examDate, packIds, updatedAt: nowIso() };
    if (b.profile && typeof b.profile === 'object') {
      const mc = Number(b.profile.mcCount), es = Number(b.profile.essayCount), w = Number(b.profile.essayWeight);
      rec.profile = {
        mcCount: Number.isFinite(mc) && mc >= 0 ? Math.min(100, Math.round(mc)) : null,
        essayCount: Number.isFinite(es) && es >= 0 ? Math.min(100, Math.round(es)) : null,
        essayWeight: Number.isFinite(w) && w >= 0 && w <= 1 ? w : null,
      };
    } else if (b.keepProfile === true && scope !== 'default') {
      // 학생 탭에서는 시험일과 범위만 편집하므로 현재 적용되는 시험의 배점을 보존한다.
      const previous = (await store.getExam(scope)) || (await store.getExam('default'));
      if (previous && previous.profile) rec.profile = previous.profile;
    }
    await store.putExam(scope, rec);
    return j(200, { ok: true, scope, exam: rec });
  }

  /* 수업 과제 배정 — 수업시간에 반 전원이 같은 세트를 진행하게 한다(§6) */
  if (p === '/api/naesin-ko/admin/task' && method === 'GET') {
    return j(200, { task: (await store.getTask('default')) || {} });
  }
  if (p === '/api/naesin-ko/admin/task' && method === 'POST') {
    const b = await body();
    if (!b) return j(400, { error: '올바른 JSON이 아니에요.' });
    const date = String(b.date || '').trim();
    if (!DATE_RE.test(date)) return j(400, { error: 'date는 YYYY-MM-DD' });
    const title = String(b.title || '').trim().slice(0, 80);
    if (!title) return j(400, { error: 'title 필요' });
    const typeKeys = Array.isArray(b.typeKeys)
      ? b.typeKeys.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 12) : [];
    if (!typeKeys.length) return j(400, { error: 'typeKeys 필요 (학습 유형 1개 이상)' });
    const rec = { date, title, typeKeys, updatedAt: nowIso() };
    const packId = String(b.packId || '').trim();
    if (packId) {
      if (!PACK_ID_RE.test(packId)) return j(400, { error: 'packId 형식 오류' });
      if (!(await store.getPack(packId))) return j(400, { error: '없는 팩이에요: ' + packId });
      rec.packId = packId;
    }
    if (Array.isArray(b.workIds)) rec.workIds = b.workIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20);
    await store.putTask('default', rec);
    return j(200, { ok: true, task: rec });
  }

  /* 학교 오버레이 등록(§3·§14-1) — 정본의 특정 항목을 학교 해석으로 덮어쓴다.
     overrides[]: {targetRef, answers[], note} · notes[]: {workId, text} */
  if (p === '/api/naesin-ko/admin/overlay' && method === 'GET') {
    const scope = String((ctx.query && ctx.query.get('scope')) || 'default').trim();
    const overlay = await store.getOverlay(scope);
    return j(200, { overlay: overlay || {}, scope, found: !!overlay });
  }
  if (p === '/api/naesin-ko/admin/overlay' && method === 'POST') {
    const b = await body();
    if (!b) return j(400, { error: '올바른 JSON이 아니에요.' });
    const scope = String(b.scope || 'default').trim();
    if (scope !== 'default' && !CODE_RE.test(scope)) return j(400, { error: "scope는 'default' 또는 학생 코드" });
    const overrides = Array.isArray(b.overrides) ? b.overrides.slice(0, 500).map((o) => ({
      targetRef: String((o && o.targetRef) || '').trim().slice(0, 80),
      answers: Array.isArray(o && o.answers) ? o.answers.map((a) => String(a || '').slice(0, 200)).filter(Boolean) : [],
      note: String((o && o.note) || '').slice(0, 500),
    })).filter((o) => o.targetRef && o.answers.length) : [];
    const notes = Array.isArray(b.notes) ? b.notes.slice(0, 100).map((n) => ({
      workId: String((n && n.workId) || '').trim().slice(0, 60),
      text: String((n && n.text) || '').slice(0, 2000),
    })).filter((n) => n.workId && n.text) : [];
    /* 회복 편성 안전판(§5.4) — 게이트 오버라이드·병행 모드. 오버레이와 같은 scope 계약을 쓴다:
       학생 코드면 그 학생만, default면 반 전체. **until 은 필수**다 — 기한 없는 안전판은
       한 번 연 게이트를 영구히 열린 채 잊히게 만들고, 그러면 게이트가 있으나 마나가 된다. */
    let recovery = null;
    if (b.recovery && typeof b.recovery === 'object' && !Array.isArray(b.recovery)) {
      const until = String(b.recovery.until || '').trim();
      if (!DATE_RE.test(until)) return j(400, { error: '안전판에는 기한(until, YYYY-MM-DD)이 있어야 해요.' });
      const opens = Array.isArray(b.recovery.opens)
        ? b.recovery.opens.slice(0, 100).map((x) => String(x || '').trim().slice(0, 60)).filter(Boolean) : [];
      const parallel = b.recovery.parallel === true;
      /* 아무것도 안 연 안전판은 저장하지 않는다 — 기록만 남고 효과가 없으면 읽는 사람을 속인다 */
      recovery = (parallel || opens.length)
        ? { parallel, opens, until, why: String(b.recovery.why || '').slice(0, 300) } : null;
    }
    const rec = { overrides, notes, updatedAt: nowIso() };
    if (recovery) rec.recovery = recovery;
    if (size(rec) > OVERLAY_MAX_BYTES) return j(413, { error: '오버레이가 너무 커요.' });
    await store.putOverlay(scope, rec);
    return j(200, { ok: true, scope, overlay: rec });
  }

  /* 서술형 검토 큐 — 강사가 학생 답안을 나란히 보고 원터치로 확정한다(§6).
     학생 화면의 판정 라벨은 '연습 판정'이다 — 학교 채점과 다를 수 있다(§10-8). */
  if (p === '/api/naesin-ko/admin/review' && method === 'GET') {
    const want = String((ctx.query && ctx.query.get('code')) || '').trim();
    const codes = want ? [want] : await store.listSummaryCodes();
    const rows = [];
    for (const code of codes) {
      const rec = await store.getReviews(code);
      if (!rec) continue;
      const stu = await store.getStudent(code);
      (rec.reviews || []).forEach((r) => {
        rows.push({ code, name: (stu && stu.name) || '', cls: (stu && stu.cls) || '', ...r });
      });
    }
    return j(200, { reviews: rows, time: nowIso() });
  }
  if (p === '/api/naesin-ko/admin/review' && method === 'POST') {
    const b = await body();
    if (!b) return j(400, { error: '올바른 JSON이 아니에요.' });
    const code = String(b.code || '').trim();
    if (!CODE_RE.test(code)) return j(400, { error: '학생 코드 형식 오류' });
    const itemId = String(b.itemId || '').trim();
    if (!ITEM_ID_RE.test(itemId)) return j(400, { error: 'itemId 형식 오류' });
    if (!VERDICTS.includes(b.verdict)) return j(400, { error: "verdict는 pass·hold·fail" });
    const rec = await store.getReviews(code);
    if (!rec) return j(404, { error: '제출 기록이 없어요.' });
    const list = rec.reviews || [];
    const hit = list.filter((x) => x.itemId === itemId)[0];
    if (!hit) return j(404, { error: '해당 문항의 제출이 없어요.' });
    const points = Number(b.points);
    hit.teacher = {
      verdict: b.verdict,
      points: Number.isFinite(points) ? points : null,
      comment: String(b.comment || '').slice(0, 500),
      confirmedAt: nowIso(),
      /* 규칙 판정을 강사가 뒤집었는지 — 파일럿의 '뒤집기율' 지표가 이 값을 센다(§11) */
      flipped: !!(hit.rule && hit.rule.verdict && hit.rule.verdict !== b.verdict),
    };
    const next = { reviews: list, updatedAt: nowIso() };
    await store.putReviews(code, next);
    return j(200, { ok: true, review: hit });
  }

  /* 성취도 대시보드 원천 — 요약 키만 읽는다(§8 저장 예산). */
  if (p === '/api/naesin-ko/admin/overview' && method === 'GET') {
    const students = [];
    for (const code of await store.listSummaryCodes()) {
      const [stu, sum] = await Promise.all([store.getStudent(code), store.getSummary(code)]);
      students.push(naesinKoSummary(code, stu, sum));
    }
    return j(200, { students, time: nowIso() });
  }

  /* 이미 들어 있는 기록을 한 번 청소한다 — 쓰기·읽기 가드는 앞으로를 막을 뿐이고,
     어제까지 쌓인 발문은 KV 에 그대로 있다. 야간 백업은 10일이면 저절로 밀려 나간다.
     GET 은 세어만 보고(먼저 규모를 보고 누른다) POST 가 실제로 지운다. */
  if (p === '/api/naesin-ko/admin/scrub' && (method === 'GET' || method === 'POST')) {
    const dry = method === 'GET';
    let records = 0, labels = 0, touched = 0;
    for (const code of await store.listStateCodes()) {
      const rec = await store.getState(code);
      if (!rec || !rec.state) continue;
      records += 1;
      const n = scrubWrongLabels(rec.state, { countOnly: dry });
      if (!n) continue;
      labels += n; touched += 1;
      /* updatedAt 은 올리지 않는다 — 올리면 학생 기기의 더 새 기록이 서버 것에 밀려
         진도가 되돌아간다(앱은 savedAt 비교로 더 새 쪽을 쓴다) */
      if (!dry) await store.putState(code, rec);
    }
    return j(200, { dryRun: dry, records, touched, labels });
  }

  return j(404, { error: 'unknown api' });
}
