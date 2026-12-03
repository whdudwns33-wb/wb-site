import { serveReadingMcp } from './standard-mcp.mjs';
'use strict';
/* WB 진로독서 — Cloudflare Workers 버전 (server.mjs의 이식)
   저장: KV(DB 바인딩) — student:<code> / state:<code> / token:<t> / parent:<t> / pubmap / backup:<날짜>
         앱별 접두 키: vocab: / naesin: / naesinko: / haru: / hanja: (각 *-api.mjs 의 저장소 어댑터만 만진다)
   정적: [assets] dist/ (학생 앱 + /admin)
   크론: 매일 KV 스냅샷(backup:) 10개 보관 */

import { handleVocab, dumpVocab, sendNightPushes, vocabSummary } from './vocab-api.mjs';
import { handleNaesin, isReservedCode, dropReservedRows, naesinBodyLimit } from './naesin-api.mjs';
import { handleStudio } from './naesin-studio.mjs';
import { handleHaru, haruBodyLimit, allowedApp, appOfPath, dropStudentHaru, dumpHaru, weeklyAgg } from './haru-api.mjs';
import { handleNaesinKo, naesinKoBodyLimit } from './naesin-ko-api.mjs';
import { handleKoPapers, isKoPaperPath } from './naesin-ko-paper.mjs';
import { handlePaperTeacherSession, isPaperTeacherOrigin, PAPER_TEACHER_SESSION_PATH, resolvePaperTeacher } from './naesin-ko-teacher-session.mjs';
import { handleNaesinTg, naesinTgBodyLimit } from './naesin-tg-api.mjs';
import { handleHanja, hanjaBodyLimit, dropStudentHanja, dumpHanja } from './hanja-api.mjs';
import { handleChunk, dropStudentChunk, pushDueChunk } from './chunk-api.mjs';
import { handleLetter, letterBodyLimit, dropStudentLetter, dumpLetter, pushDueIssues } from './letter-api.mjs';
import { checkAdminLogin } from './admin-auth.mjs';
import { handlePortalFamilyLink, readPortalLinkBody, withPortalFamilies } from './portal-family.mjs';
import { bookIndex, cleanWords, coachingCard, confirmAllPlan, findBook, readyToConfirm, sourceSummary, validProgress, withOverlay } from './textbook.mjs';
import { parseRoster } from './roster.mjs';
import { readJsonBody } from './request-body.mjs';

const TOKEN_TTL_S = 60 * 60 * 24 * 30;
const STATE_MAX_BYTES = 900_000;   // 학생 기록 1건 최대 크기
const RL_MAX_FAILS = 20;           // 15분당 로그인 실패 허용 횟수
const BACKUP_KEEP = 10;

/* nosniff — 정적 자산은 _headers 가 붙이지만 워커가 직접 만든 응답에는 붙지 않았다.
   API JSON 을 브라우저가 HTML 로 추측 렌더하는 길을 막는다(학생이 보낸 문자열이 JSON 에 실려 나간다). */
const json = (code, obj) => new Response(JSON.stringify(obj), {
  status: code,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

const nowIso = () => new Date().toISOString();

function dkeyOffset(off) {
  const d = new Date(Date.now() + 9 * 3600 * 1000); // KST 기준 날짜
  d.setUTCDate(d.getUTCDate() + off);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

function summarize(code, stu, st) {
  const base = { code, name: stu?.name || '', cls: stu?.cls || '', grade: stu?.grade || '', level: stu?.level || '', linked: !!st };
  if (!st || !st.state) return { ...base, today: false, streak: 0, week: 0, reads: 0, acc: null, vocab: 0, scraps: 0, reports: 0, redbook: 0, train: 0, appLevel: '', lastActive: st ? st.updatedAt : null };
  const S = st.state;
  const days = S.days || {};
  let streak = 0; let k = dkeyOffset(0);
  if (!days[k]) k = dkeyOffset(-1);
  while (days[k] && streak < 999) {
    streak++;
    const d = new Date(k + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1);
    k = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
  }
  let week = 0; for (let i = 0; i < 7; i++) if (days[dkeyOffset(-i)]) week++;
  const quiz = Object.values(S.quiz || {});
  const qt = quiz.reduce((s, q) => s + (q.total || 0), 0);
  const qc = quiz.reduce((s, q) => s + (q.correct || 0), 0);
  return {
    ...base,
    today: !!days[dkeyOffset(0)], streak, week,
    reads: Object.keys(S.readings || {}).length,
    acc: qt ? Math.round(qc / qt * 100) : null,
    vocab: (S.vocab || []).length,
    scraps: Object.keys(S.scraps || {}).length,
    reports: (S.reports || []).length,
    redbook: (S.redbook || []).length,
    train: (S.train || []).length,
    appLevel: S.profile ? S.profile.level : '',
    lastActive: st.updatedAt,
  };
}

const PEND_TTL_S = 1800;   /* 연동 요청은 30분 뒤 사라진다 */

async function newToken(env, code, admin) {
  const t = crypto.randomUUID().replace(/-/g, '');
  await env.DB.put('token:' + t, JSON.stringify({ code, admin: !!admin }), { expirationTtl: TOKEN_TTL_S });
  return t;
}

async function auth(env, req) {
  const h = req.headers.get('authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!t) return null;
  return await env.DB.get('token:' + t, 'json');
}

/* 로그인 무차별 대입 완화 — 실패 횟수만 센다(성공 경로는 KV 쓰기 없음) */
function rlKey(req, bucket) {
  return 'rl:' + bucket + ':' + (req.headers.get('cf-connecting-ip') || 'unknown');
}
async function rlBlocked(env, req, bucket) {
  const n = parseInt(await env.DB.get(rlKey(req, bucket)), 10) || 0;
  return n >= RL_MAX_FAILS;
}
async function rlFail(env, req, bucket) {
  const key = rlKey(req, bucket);
  const n = parseInt(await env.DB.get(key), 10) || 0;
  await env.DB.put(key, String(n + 1), { expirationTtl: 900 });
}

async function kvListAll(env, prefix) {
  const keys = []; let cursor;
  do {
    const r = await env.DB.list({ prefix, cursor });
    keys.push(...r.keys.map(k => k.name));
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return keys;
}

/* 워드브레인 저장소 어댑터 — vocab: 접두 키만 사용 (분리 가능한 격리) */
function vocabStore(env) {
  return {
    getState: (c) => env.DB.get('vocab:state:' + c, 'json'),
    putState: (c, rec) => env.DB.put('vocab:state:' + c, JSON.stringify(rec)),
    listStateCodes: async () => (await kvListAll(env, 'vocab:state:')).map(k => k.slice('vocab:state:'.length)),
    getStudent: (c) => env.DB.get('student:' + c, 'json'),
    getMnemo: (k) => env.DB.get('vocab:mnemo:' + k, 'json'),
    putMnemo: (k, rec) => env.DB.put('vocab:mnemo:' + k, JSON.stringify(rec)),
    listMnemos: async () => {
      const out = [];
      for (const k of await kvListAll(env, 'vocab:mnemo:')) {
        const v = await env.DB.get(k, 'json');
        if (v) out.push(v);
      }
      return out;
    },
    getPush: (c) => env.DB.get('vocab:push:' + c, 'json'),
    putPush: (c, rec) => env.DB.put('vocab:push:' + c, JSON.stringify(rec)),
    delPush: (c) => env.DB.delete('vocab:push:' + c),
    listPushCodes: async () => (await kvListAll(env, 'vocab:push:')).map(k => k.slice('vocab:push:'.length)),
    getAssign: (c) => env.DB.get('vocab:assign:' + c, 'json'),
    putAssign: (c, rec) => env.DB.put('vocab:assign:' + c, JSON.stringify(rec)),
    listAssignCodes: async () => (await kvListAll(env, 'vocab:assign:')).map(k => k.slice('vocab:assign:'.length)),
    /* AI 호출 장부 — 하루치 한 칸. KV에 원자적 증가가 없어 동시 요청 몇 개는 같은 수를
       읽을 수 있다. 하루 수백 회 규모에서 몇 회 오차라 그대로 둔다(ai-quota.mjs 참고). */
    getUsage: () => env.DB.get('vocab:usage', 'json'),
    putUsage: (rec) => env.DB.put('vocab:usage', JSON.stringify(rec)),
    /* 아레나 오늘 판 — 키는 「반|날짜」. 45일 뒤 저절로 지워지게 둔다. */
    getArena: (k) => env.DB.get('vocab:arena:' + k, 'json'),
    putArena: (k, rec) => env.DB.put('vocab:arena:' + k, JSON.stringify(rec), { expirationTtl: 45 * 86400 }),
  };
}
/* 내신 저장소 어댑터 — naesin: 접두 키만 사용 (vocab과 같은 분리 가능한 격리).
   팩 콘텐츠는 KV에만 존재한다 — 기획서 §9.3. */
function naesinStore(env) {
  return {
    getPack: (id) => env.DB.get('naesin:pack:' + id, 'json'),
    putPack: (id, rec) => env.DB.put('naesin:pack:' + id, JSON.stringify(rec)),
    deletePack: (id) => env.DB.delete('naesin:pack:' + id),
    getPackIds: () => env.DB.get('naesin:packs', 'json'),
    putPackIds: (ids) => env.DB.put('naesin:packs', JSON.stringify(ids)),
    /* 학생 → 교과서 코드 (naesin:books). 학교를 기록하지 않는 이유는 server.mjs 쪽 주석과 같다. */
    getBooks: () => env.DB.get('naesin:books', 'json'),
    putBooks: (map) => env.DB.put('naesin:books', JSON.stringify(map)),
    getState: (c) => env.DB.get('naesin:state:' + c, 'json'),
    putState: (c, rec) => env.DB.put('naesin:state:' + c, JSON.stringify(rec)),
    listStateCodes: async () => (await kvListAll(env, 'naesin:state:')).map(k => k.slice('naesin:state:'.length)),
    getExam: (s) => env.DB.get('naesin:exam:' + s, 'json'),
    putExam: (s, rec) => env.DB.put('naesin:exam:' + s, JSON.stringify(rec)),
    deleteExam: (s) => env.DB.delete('naesin:exam:' + s),
    listExamScopes: async () => (await kvListAll(env, 'naesin:exam:')).map(k => k.slice('naesin:exam:'.length)),
    getTask: (s) => env.DB.get('naesin:task:' + s, 'json'),
    putTask: (s, rec) => env.DB.put('naesin:task:' + s, JSON.stringify(rec)),
    /* 문항 신고 — 팩별 배열. 학생이 올리고 강사가 처리한다(팩 정오표의 원천) */
    getReports: (id) => env.DB.get('naesin:report:' + id, 'json'),
    putReports: (id, list) => env.DB.put('naesin:report:' + id, JSON.stringify(list)),
    /* 수업 라이브 세션 — 지금 이 단계·투사 문제와 그 응답. 만료(4시간) 판정은 읽는 쪽이 한다.
       KV 는 만료를 걸 수 있지만(expirationTtl) 단계를 연장할 때마다 새로 써야 하고,
       만료된 값을 강사 화면이 「끝난 수업」으로 보여 줄 수도 있어 값은 남기고 판정만 한다. */
    /* 팩 제작 AI 추출의 하루 사용 장부(기획서 §13-8) — 학생용 AI 한도(vocab)와 따로 센다.
       둘을 한 장부에 담으면 팩 하나 만들다 학생들의 연상 만들기가 막힌다. */
    getAiUse: () => env.DB.get('naesin:aiuse', 'json'),
    putAiUse: (rec) => env.DB.put('naesin:aiuse', JSON.stringify(rec)),
    getLive: (s) => env.DB.get('naesin:live:' + s, 'json'),
    putLive: (s, rec) => env.DB.put('naesin:live:' + s, JSON.stringify(rec)),
    deleteLive: (s) => Promise.all([env.DB.delete('naesin:live:' + s), env.DB.delete('naesin:livevote:' + s)]),
    getVotes: (s) => env.DB.get('naesin:livevote:' + s, 'json'),
    putVotes: (s, rec) => env.DB.put('naesin:livevote:' + s, JSON.stringify(rec)),
    /* 팩 제작 작업 — 초안·검수 상태. 원천 텍스트는 구매 자료라 따로 둔다(jobsrc)
       목록 조회가 매번 수 MB를 읽지 않게. 작업을 지우면 원천도 함께 지운다. */
    getJob: (id) => env.DB.get('naesin:job:' + id, 'json'),
    putJob: (id, rec) => env.DB.put('naesin:job:' + id, JSON.stringify(rec)),
    deleteJob: (id) => env.DB.delete('naesin:job:' + id),
    listJobs: async () => {
      const keys = await kvListAll(env, 'naesin:job:');
      const out = [];
      for (const k of keys) { const v = await env.DB.get(k, 'json'); if (v) out.push(v); }
      return out;
    },
    getJobSrc: (id) => env.DB.get('naesin:jobsrc:' + id, 'json'),
    putJobSrc: (id, rec) => env.DB.put('naesin:jobsrc:' + id, JSON.stringify(rec)),
    deleteJobSrc: (id) => env.DB.delete('naesin:jobsrc:' + id),
    /* 시험 결과 — 키는 naesin:result:<코드>:<시험일>. 코드도 날짜도 콜론을 못 쓰므로
       키에서 둘을 그대로 되읽을 수 있다(listResults). 학생 하나가 시험마다 한 줄. */
    getResult: (c, d) => env.DB.get('naesin:result:' + c + ':' + d, 'json'),
    putResult: (c, d, rec) => env.DB.put('naesin:result:' + c + ':' + d, JSON.stringify(rec)),
    deleteResult: (c, d) => env.DB.delete('naesin:result:' + c + ':' + d),
    listResults: async () => {
      const out = [];
      for (const k of await kvListAll(env, 'naesin:result:')) {
        const rec = await env.DB.get(k, 'json');
        if (!rec) continue;
        const [code, examDate] = k.slice('naesin:result:'.length).split(':');
        out.push({ ...rec, code, examDate });
      }
      return out;
    },
    getStudent: (c) => env.DB.get('student:' + c, 'json'),
  };
}
/* 국어브레인 저장소 어댑터 — naesinko: 접두 키만 사용.
   영어(naesin:)와 달리 요약·서술형·오버레이를 state에서 분리한 별도 키로 둔다
   (국어 기획서 §8 저장 예산 — overview가 state를 통째로 읽지 않게). */
/* 청크브레인 저장소 어댑터 — chunk: 접두 키만. 콘텐츠는 정적 자산이라 KV 에는 학생 기록·요약뿐이다. */
function portalFamilyStore(env) {
  return {
    getFamily: (t) => env.DB.get('portal-family:' + t, 'json'),
    putFamily: (t, rec) => env.DB.put('portal-family:' + t, JSON.stringify(rec)),
    listFamilyTokens: async () => (await kvListAll(env, 'portal-family:')).map(k => k.slice('portal-family:'.length)),
    getParentCode: (t) => env.DB.get('parent:' + t),
    putParent: (t, c) => env.DB.put('parent:' + t, c),
    getStudent: (c) => env.DB.get('student:' + c, 'json'),
    putStudent: (c, rec) => env.DB.put('student:' + c, JSON.stringify(rec)),
    listStudentCodes: async () => (await kvListAll(env, 'student:')).map(k => k.slice('student:'.length)),
  };
}

function chunkStore(env) {
  return {
    getState: (c) => env.DB.get('chunk:state:' + c, 'json'),
    putState: (c, rec) => env.DB.put('chunk:state:' + c, JSON.stringify(rec)),
    deleteState: (c) => env.DB.delete('chunk:state:' + c),
    getSummary: (c) => env.DB.get('chunk:summary:' + c, 'json'),
    putSummary: (c, rec) => env.DB.put('chunk:summary:' + c, JSON.stringify(rec)),
    deleteSummary: (c) => env.DB.delete('chunk:summary:' + c),
    listSummaryCodes: async () => (await kvListAll(env, 'chunk:summary:')).map(k => k.slice('chunk:summary:'.length)),
    /* 선생님 과제 — 단계·글·카드. 학생 앱이 켤 때 받아 단계를 맞추고 과제 카드를 띄운다 */
    getAssign: (c) => env.DB.get('chunk:assign:' + c, 'json'),
    putAssign: (c, rec) => env.DB.put('chunk:assign:' + c, JSON.stringify(rec)),
    deleteAssign: (c) => env.DB.delete('chunk:assign:' + c),
    listAssignCodes: async () => (await kvListAll(env, 'chunk:assign:')).map(k => k.slice('chunk:assign:'.length)),
    /* 선생님 지문 — 키 하나에 전부({items, updatedAt}). 학생 앱이 켤 때 한 번에 받는다 */
    getCustoms: () => env.DB.get('chunk:customs', 'json'),
    putCustoms: (rec) => env.DB.put('chunk:customs', JSON.stringify(rec)),
    ...withPortalFamilies(portalFamilyStore(env)),
    /* 가족 알림 구독 — chunk:push:f:<ptoken>. 워드브레인·브레인레터와 같은 VAPID 키를 쓰되 키 공간은 따로 */
    getPush: (k) => env.DB.get('chunk:push:' + k, 'json'),
    putPush: (k, rec) => env.DB.put('chunk:push:' + k, JSON.stringify(rec)),
    delPush: (k) => env.DB.delete('chunk:push:' + k),
    listPushKeys: async () => (await kvListAll(env, 'chunk:push:')).map((k) => k.slice('chunk:push:'.length)),
  };
}

/* 탐구브레인 저장소 어댑터 — naesintg: 접두 키만. 쪽 그림은 쪽마다 한 키(문제지 한 건을 통째로 두면 KV 값 상한에 닿는다). */
function naesinTgStore(env) {
  const get = (k) => env.DB.get(k, 'json');
  const put = (k, v) => env.DB.put(k, JSON.stringify(v));
  return {
    getSheet: (id) => get('naesintg:sheet:' + id), putSheet: (id, rec) => put('naesintg:sheet:' + id, rec), delSheet: (id) => env.DB.delete('naesintg:sheet:' + id),
    getSheetIds: () => get('naesintg:sheets'), putSheetIds: (ids) => put('naesintg:sheets', ids),
    getPage: (id, n) => env.DB.get('naesintg:page:' + id + ':' + n), putPage: (id, n, data) => env.DB.put('naesintg:page:' + id + ':' + n, data),
    delPage: (id, n) => env.DB.delete('naesintg:page:' + id + ':' + n),
    getState: (c) => get('naesintg:state:' + c), putState: (c, rec) => put('naesintg:state:' + c, rec),
    listStateCodes: async () => (await kvListAll(env, 'naesintg:state:')).map((k) => k.slice('naesintg:state:'.length)),
    getExam: (s) => get('naesintg:exam:' + s), putExam: (s, rec) => put('naesintg:exam:' + s, rec),
    getTasks: () => get('naesintg:tasks'), putTasks: (v) => put('naesintg:tasks', v),
    getStudent: (c) => get('student:' + c),
    listStudentCodes: async () => (await kvListAll(env, 'student:')).map((k) => k.slice('student:'.length)),
  };
}

function koPapers(env, objectName = 'wb-naesin-ko') {
  if (!env.NAESIN_KO_PAPERS) return null;
  const object=env.NAESIN_KO_PAPERS.get(env.NAESIN_KO_PAPERS.idFromName(objectName));
  return async (action,args)=>{
    const response=await object.fetch('https://papers.internal/operate',{method:'POST',body:JSON.stringify({action,args})});
    if (!response.ok) throw new Error('Paper storage unavailable');
    return response.json();
  };
}

function naesinKoStore(env) {
  return {
    getPack: (id) => env.DB.get('naesinko:pack:' + id, 'json'),
    putPack: (id, rec) => env.DB.put('naesinko:pack:' + id, JSON.stringify(rec)),
    getPackIds: () => env.DB.get('naesinko:packs', 'json'),
    putPackIds: (ids) => env.DB.put('naesinko:packs', JSON.stringify(ids)),
    /* 검수 대기 목록 — 팩과 다른 키다. 학생에게 갈 것과 안 갈 것을 저장 계층에서부터 가른다. */
    getPending: (id) => env.DB.get('naesinko:pending:' + id, 'json'),
    putPending: (id, rec) => env.DB.put('naesinko:pending:' + id, JSON.stringify(rec)),
    getState: (c) => env.DB.get('naesinko:state:' + c, 'json'),
    putState: (c, rec) => env.DB.put('naesinko:state:' + c, JSON.stringify(rec)),
    listStateCodes: async () => (await kvListAll(env, 'naesinko:state:')).map(k => k.slice('naesinko:state:'.length)),
    getSummary: (c) => env.DB.get('naesinko:summary:' + c, 'json'),
    putSummary: (c, rec) => env.DB.put('naesinko:summary:' + c, JSON.stringify(rec)),
    listSummaryCodes: async () => (await kvListAll(env, 'naesinko:summary:')).map(k => k.slice('naesinko:summary:'.length)),
    getReviews: (c) => env.DB.get('naesinko:review:' + c, 'json'),
    putReviews: (c, rec) => env.DB.put('naesinko:review:' + c, JSON.stringify(rec)),
    getOverlay: (s) => env.DB.get('naesinko:overlay:' + s, 'json'),
    putOverlay: (s, rec) => env.DB.put('naesinko:overlay:' + s, JSON.stringify(rec)),
    getExam: (s) => env.DB.get('naesinko:exam:' + s, 'json'),
    putExam: (s, rec) => env.DB.put('naesinko:exam:' + s, JSON.stringify(rec)),
    getTask: (s) => env.DB.get('naesinko:task:' + s, 'json'),
    putTask: (s, rec) => env.DB.put('naesinko:task:' + s, JSON.stringify(rec)),
    getStudent: (c) => env.DB.get('student:' + c, 'json'),
    listStudentCodes: async () => (await kvListAll(env, 'student:')).map(key => key.slice('student:'.length)),
  };
}

/* 하루브레인 저장소 어댑터 — haru: 접두 키만 (설계안 §7-5). 학생 기록은 쓰기 주체별 3키(state·mock·paper).
   퇴원·파기는 정확 접두 4계열만 지운다 — haru:paperkey:* 는 원장의 대응표라 와일드카드로 삼키면 안 된다. */
export function haruStore(env) {
  const get = (k) => env.DB.get(k, 'json');
  const put = (k, v) => env.DB.put(k, JSON.stringify(v));
  const del = (k) => env.DB.delete(k);
  return {
    getPack: (id) => get('haru:pack:' + id), putPack: (id, rec) => put('haru:pack:' + id, rec), deletePack: (id) => del('haru:pack:' + id),
    getPackIds: () => get('haru:packs'), putPackIds: (ids) => put('haru:packs', ids),
    getPaperKey: (id) => get('haru:paperkey:' + id), putPaperKey: (id, rec) => put('haru:paperkey:' + id, rec),
    getPaperKeyIds: () => get('haru:paperkeys'), putPaperKeyIds: (ids) => put('haru:paperkeys', ids),
    getPlan: (c) => get('haru:plan:' + c), putPlan: (c, rec) => put('haru:plan:' + c, rec), deletePlan: (c) => del('haru:plan:' + c),
    getPlanIds: () => get('haru:plans'), putPlanIds: (ids) => put('haru:plans', ids),
    getAtoms: () => get('haru:atoms'), putAtoms: (rec) => put('haru:atoms', rec),
    getState: (c) => get('haru:state:' + c), putState: (c, rec) => put('haru:state:' + c, rec), deleteState: (c) => del('haru:state:' + c),
    listStateCodes: async () => (await kvListAll(env, 'haru:state:')).map(k => k.slice('haru:state:'.length)),
    getMock: (c) => get('haru:mock:' + c), putMock: (c, rec) => put('haru:mock:' + c, rec), deleteMock: (c) => del('haru:mock:' + c),
    getPaper: (c) => get('haru:paper:' + c), putPaper: (c, rec) => put('haru:paper:' + c, rec), deletePaper: (c) => del('haru:paper:' + c),
    getParent: (t) => get('haru:parent:' + t), putParent: (t, rec) => put('haru:parent:' + t, rec), deleteParent: (t) => del('haru:parent:' + t),
    getDist: (c, k) => get('haru:dist:' + c + ':' + k), putDist: (c, k, rec) => put('haru:dist:' + c + ':' + k, rec),
    getReports: (id) => get('haru:report:' + id), putReports: (id, list) => put('haru:report:' + id, list),
    getAgg: (w) => get('haru:agg:' + w), putAgg: (w, rec) => put('haru:agg:' + w, rec),
    getStudent: (c) => get('student:' + c), putStudent: (c, rec) => put('student:' + c, rec),
    listStudentCodes: async () => (await kvListAll(env, 'student:')).map(k => k.slice('student:'.length)),
  };
}

/* 어휘브레인 저장소 어댑터 — hanja: 접두 키만. 단어장 본문(hanja:book:<id>)과 목록(hanja:books, 본문 없는 메타)을
   나눠 둔다 — 학생 목록 조회가 단어장 본문을 읽지 않게. 퇴원은 state·assign 두 키만 지운다. */
function hanjaStore(env) {
  const get = (k) => env.DB.get(k, 'json');
  const put = (k, v) => env.DB.put(k, JSON.stringify(v));
  const del = (k) => env.DB.delete(k);
  return {
    getBook: (id) => get('hanja:book:' + id), putBook: (id, rec) => put('hanja:book:' + id, rec), deleteBook: (id) => del('hanja:book:' + id),
    getBookIds: () => get('hanja:books'), putBookIds: (list) => put('hanja:books', list),
    getState: (c) => get('hanja:state:' + c), putState: (c, rec) => put('hanja:state:' + c, rec), deleteState: (c) => del('hanja:state:' + c),
    listStateCodes: async () => (await kvListAll(env, 'hanja:state:')).map(k => k.slice('hanja:state:'.length)),
    getAssign: (c) => get('hanja:assign:' + c), putAssign: (c, rec) => put('hanja:assign:' + c, rec), deleteAssign: (c) => del('hanja:assign:' + c),
    listAssignCodes: async () => (await kvListAll(env, 'hanja:assign:')).map(k => k.slice('hanja:assign:'.length)),
    /* 요약은 기록 저장 시점에 서버가 쓴다 — 현황판이 학생 수만큼 400KB 기록을 읽지 않게 */
    getSummary: (c) => get('hanja:summary:' + c), putSummary: (c, rec) => put('hanja:summary:' + c, rec), deleteSummary: (c) => del('hanja:summary:' + c),
    listSummaryCodes: async () => (await kvListAll(env, 'hanja:summary:')).map(k => k.slice('hanja:summary:'.length)),
    getTask: (s) => get('hanja:task:' + s), putTask: (s, rec) => put('hanja:task:' + s, rec), deleteTask: (s) => del('hanja:task:' + s),
    listTaskScopes: async () => (await kvListAll(env, 'hanja:task:')).map(k => k.slice('hanja:task:'.length)),
    getStrokes: () => get('hanja:strokes'), putStrokes: (rec) => put('hanja:strokes', rec),
    getPush: (c) => get('hanja:push:' + c), putPush: (c, rec) => put('hanja:push:' + c, rec), delPush: (c) => del('hanja:push:' + c),
    listPushCodes: async () => (await kvListAll(env, 'hanja:push:')).map(k => k.slice('hanja:push:'.length)),
    getRemap: (id) => get('hanja:remap:' + id), putRemap: (id, rec) => put('hanja:remap:' + id, rec), deleteRemap: (id) => del('hanja:remap:' + id),
    getStudent: (c) => get('student:' + c),
    listStudentCodes: async () => (await kvListAll(env, 'student:')).map(k => k.slice('student:'.length)),
  };
}

/* 브레인레터 저장소 어댑터 — letter: 접두 키만(호·학생 기록·AI 장부). 가족 링크는 진로독서의 parent:<t> 를 그대로 읽는다 —
   가정마다 링크가 하나여야 주간 문자에 링크를 두 개 넣는 일이 없다. 학생 레코드 쓰기는 letterTier·ptoken 두 필드뿐이다. */
function letterStore(env) {
  const get = (k) => env.DB.get(k, 'json');
  const put = (k, v) => env.DB.put(k, JSON.stringify(v));
  return {
    getIssue: (id) => get('letter:issue:' + id), putIssue: (id, rec) => put('letter:issue:' + id, rec), deleteIssue: (id) => env.DB.delete('letter:issue:' + id),
    getIssueIds: () => get('letter:issues'), putIssueIds: (ids) => put('letter:issues', ids),
    getState: (c) => get('letter:state:' + c), putState: (c, rec) => put('letter:state:' + c, rec), deleteState: (c) => env.DB.delete('letter:state:' + c),
    listStateCodes: async () => (await kvListAll(env, 'letter:state:')).map((k) => k.slice('letter:state:'.length)),
    ...withPortalFamilies(portalFamilyStore(env)),
    getAiUse: () => get('letter:aiuse'), putAiUse: (rec) => put('letter:aiuse', rec),
    /* 사진 — 바이트는 값, 종류·크기·이름은 KV 메타데이터(목록을 훑을 때 값을 안 읽어도 되게) */
    getImage: async (id) => { const r = await env.DB.getWithMetadata('letter:img:' + id, 'arrayBuffer'); return r && r.value ? { bytes: r.value, meta: r.metadata || {} } : null; },
    putImage: (id, bytes, meta) => env.DB.put('letter:img:' + id, bytes, { metadata: meta }),
    deleteImage: (id) => env.DB.delete('letter:img:' + id),
    listImages: async () => {
      const out = []; let cursor;
      do { const r = await env.DB.list({ prefix: 'letter:img:', cursor }); r.keys.forEach((k) => out.push({ id: k.name.slice('letter:img:'.length), ...(k.metadata || {}) })); cursor = r.list_complete ? null : r.cursor; } while (cursor);
      return out;
    },
    /* 새 호 알림 구독 — s:<학생 코드> · f:<가족 토큰> */
    getPush: (k) => get('letter:push:' + k), putPush: (k, rec) => put('letter:push:' + k, rec), delPush: (k) => env.DB.delete('letter:push:' + k),
    listPushKeys: async () => (await kvListAll(env, 'letter:push:')).map((k) => k.slice('letter:push:'.length)),
    getCalendar: () => get('letter:calendar'), putCalendar: (rec) => put('letter:calendar', rec),
  };
}

function vocabPushEnv(env) {
  return {
    publicKey: env.VAPID_PUBLIC_KEY || '',
    privateJwk: env.VAPID_PRIVATE_JWK || '',
    subject: env.VAPID_SUBJECT || 'mailto:admin@wb.local',
  };
}

async function fullDump(env) {
  const students = {}; const states = {};
  const portalFamilies = {};
  for (const token of await portalFamilyStore(env).listFamilyTokens())
    portalFamilies[token] = await portalFamilyStore(env).getFamily(token);
  const codes = new Set();
  for (const prefix of ['student:', 'state:']) {
    (await kvListAll(env, prefix)).forEach(k => codes.add(k.slice(prefix.length)));
  }
  for (const code of codes) {
    const [stu, st] = await Promise.all([
      env.DB.get('student:' + code, 'json'),
      env.DB.get('state:' + code, 'json'),
    ]);
    if (stu) students[code] = stu;
    if (st) states[code] = st;
  }
  const vocab = await dumpVocab(vocabStore(env));
  /* 강사가 손으로 만든 것도 담는다 — 빠지면 복구 후 낱말 검수를 처음부터 다시 해야 한다 */
  const [textbook, pubmap, textbookSrc] = await Promise.all([env.DB.get('textbook','json'), env.DB.get('pubmap','json'), env.DB.get('textbook-src','json')]);
  /* 내신브레인 — 학생 기록·시험 배정만 담는다. 팩 본문은 원장이 보관한 원본 JSON으로
     재업로드할 수 있고, 담으면 스냅샷이 팩 크기(수 MB)만큼 부풀어서 id 목록만 남긴다. */
  const naesin = { packIds: (await env.DB.get('naesin:packs', 'json')) || [], states: {}, exams: {}, tasks: {}, results: {} };
  for (const k of await kvListAll(env, 'naesin:state:'))
    naesin.states[k.slice('naesin:state:'.length)] = await env.DB.get(k, 'json');
  for (const k of await kvListAll(env, 'naesin:exam:'))
    naesin.exams[k.slice('naesin:exam:'.length)] = await env.DB.get(k, 'json');
  for (const k of await kvListAll(env, 'naesin:task:'))
    naesin.tasks[k.slice('naesin:task:'.length)] = await env.DB.get(k, 'json');
  /* 시험 결과는 강사가 손으로 넣은 유일한 실제 성과 자료다 — 잃으면 다시 만들 수 없어서 담는다.
     로컬 store.naesinSnapshot 과 같은 모양({[코드]:{[시험일]:rec}}). */
  for (const k of await kvListAll(env, 'naesin:result:')) {
    const [code, examDate] = k.slice('naesin:result:'.length).split(':');
    (naesin.results[code] = naesin.results[code] || {})[examDate] = await env.DB.get(k, 'json');
  }
  /* 국어브레인 — 학생 기록과 **강사가 손으로 만든 것**(오버레이·서술형 확정)을 담는다.
     팩 본문은 영어와 같은 이유로 id 목록만 남긴다. */
  const naesinKo = { states: {}, summaries: {}, reviews: {}, overlays: {}, exams: {}, tasks: {},
    packIds: (await env.DB.get('naesinko:packs', 'json')) || [] };
  for (const [prefix, bucket] of [
    ['naesinko:state:', naesinKo.states], ['naesinko:summary:', naesinKo.summaries],
    ['naesinko:review:', naesinKo.reviews], ['naesinko:overlay:', naesinKo.overlays],
    ['naesinko:exam:', naesinKo.exams], ['naesinko:task:', naesinKo.tasks],
  ]) {
    for (const k of await kvListAll(env, prefix)) bucket[k.slice(prefix.length)] = await env.DB.get(k, 'json');
  }
  /* 하루브레인 — 학생 기록 본문(state·mock·paper)·대응표·플랜을 담는다. id 만 넣으면 기록의 백업이 KV 단일 사본이 된다(설계안 §7-5). 팩 본문은 내신과 같은 이유로 id 만. */
  const haru = await dumpHaru(haruStore(env));
  /* 청크브레인 — 학생 기록·요약 두 계열. 콘텐츠는 저장소에 없다(정적 자산). */
  const chunk = { states: {}, summaries: {}, assigns: {}, customs: null };
  for (const [pre, tgt] of [['chunk:state:', chunk.states], ['chunk:summary:', chunk.summaries], ['chunk:assign:', chunk.assigns]]) {
    for (const k of await kvListAll(env, pre)) { const v = await env.DB.get(k, 'json'); if (v) tgt[k.slice(pre.length)] = v; }
  }
  chunk.customs = await env.DB.get('chunk:customs', 'json');   /* 선생님 지문(키 하나) — 백업에 같이 담는다 */
  /* 브레인레터 — 호 본문(원장이 쓴 것)과 학생 기록. 팩과 달리 라이선스 원문이 아니라 통째로 담는다 */
  const letter = await dumpLetter(letterStore(env));
  /* 어휘브레인 — 목록(메타)·학생 기록·배정. 단어장 본문은 내신 팩과 같은 이유로 id 만 */
  const hanja = await dumpHanja(hanjaStore(env));
  /* 탐구브레인 — 학생 기록·시험 배정·과제와 문제지 목록(메타). 문제지 본문·쪽 그림은 구매 자료라 팩과 같은 이유로 뺀다.
     로컬 store.naesinTgSnapshot 과 같은 모양. */
  const naesinTg = { sheetIds: (await env.DB.get('naesintg:sheets', 'json')) || [], states: {}, exams: {},
    tasks: (await env.DB.get('naesintg:tasks', 'json')) || [] };
  for (const [pre, tgt] of [['naesintg:state:', naesinTg.states], ['naesintg:exam:', naesinTg.exams]]) {
    for (const k of await kvListAll(env, pre)) tgt[k.slice(pre.length)] = await env.DB.get(k, 'json');
  }
  return { service: 'wb-reading', savedAt: nowIso(), students, portalFamilies, states, vocab, textbook: textbook || {}, pubmap: pubmap || {}, naesin, naesinKo, textbookSrc: textbookSrc || {}, haru, chunk, letter, hanja, naesinTg };
}

async function snapshotBackup(env) {
  const dump = await fullDump(env);
  const day = dkeyOffset(0);
  await env.DB.put('backup:' + day, JSON.stringify(dump));
  const keys = (await kvListAll(env, 'backup:')).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - BACKUP_KEEP))) await env.DB.delete(k);
  return day;
}

/* 지문 제목 맵 (학부모 리포트용) — 정적 자산에서 읽어 10분 캐시 */
let TITLE_CACHE = { t: 0, map: null };
async function titleMap(env, origin) {
  if (TITLE_CACHE.map && Date.now() - TITLE_CACHE.t < 600_000) return TITLE_CACHE.map;
  try {
    const r = await env.ASSETS.fetch(new Request(origin + '/articles.json'));
    const d = await r.json();
    const m = {};
    for (const a of d.articles || []) {
      m[a.id] = {};
      for (const lv of ['L1', 'L2', 'L3', 'L4']) if (a.levels && a.levels[lv]) m[a.id][lv] = a.levels[lv].title;
    }
    TITLE_CACHE = { t: Date.now(), map: m };
  } catch (e) { TITLE_CACHE = { t: Date.now(), map: TITLE_CACHE.map || {} }; }
  return TITLE_CACHE.map;
}

/* 교재(어휘가 독해다) 원문 — 예전엔 정적 자산이었지만 공개 저장소에 파일이 그대로
   노출되어 KV(textbook-src)로 옮겼다(2026-09, 관리 웹에서 업로드). 10분 캐시. */
let TB_CACHE = { t: 0, data: null };
async function textbookRaw(env, origin) {
  if (TB_CACHE.data && Date.now() - TB_CACHE.t < 600_000) return TB_CACHE.data;
  try {
    const rec = await env.DB.get('textbook-src', 'json');
    TB_CACHE = { t: Date.now(), data: (rec && rec.src) || { books: [] } };
  } catch (e) { TB_CACHE = { t: Date.now(), data: TB_CACHE.data || { books: [] } }; }
  return TB_CACHE.data;
}
/* 강사 검수 결과를 덧씌운 교재 — 화면에 나가는 것은 언제나 이쪽이다.
   교재 파일은 정적 자산이라 워커가 고쳐 쓸 수 없어서, 검수 결과만 KV에 따로 둔다. */
async function textbook(env, origin) {
  const [raw, ov] = await Promise.all([textbookRaw(env, origin), env.DB.get('textbook', 'json')]);
  return withOverlay(raw, ov || {});
}

function parentSummary(stu, st, titles, vst, book) {
  const sum = summarize(stu.code, stu, st);
  const S = (st && st.state) || {};
  const days = S.days || {};
  const dows = ['일', '월', '화', '수', '목', '금', '토'];
  const weekDays = [];
  for (let i = 6; i >= 0; i--) {
    const k = dkeyOffset(-i);
    const d = new Date(k + 'T12:00:00Z');
    weekDays.push({ dow: dows[d.getUTCDay()], done: !!days[k], today: i === 0 });
  }
  /* 제목을 못 찾아도 내부 id를 학부모에게 보이지 않는다 — 지문 이름이 바뀌거나 내려가면 생긴다 */
  const anyTitle = (id, lv) => (titles[id] && (titles[id][lv] || titles[id].L3 || titles[id].L2 || titles[id].L1 || titles[id].L4)) || '읽은 글';
  const recent = Object.entries(S.readings || {})
    .sort((x, y) => (y[1].date < x[1].date ? -1 : 1))
    .slice(0, 5)
    .map(([id, r]) => ({ date: r.date, title: anyTitle(id, r.level) }));
  const reports = (S.reports || []).slice(-3).reverse().map(r => ({ title: r.title || '탐구보고서', done: r.done || '' }));
  const sp = S.speed || [];
  const speed = sp.length >= 2
    ? { last: sp[sp.length - 1].cpm, delta: sp[sp.length - 1].cpm - sp[0].cpm }
    : null;
  return {
    name: stu.name, cls: stu.cls || '', grade: stu.grade || '', level: sum.level || sum.appLevel || '',
    today: sum.today, streak: sum.streak, week: sum.week, weekDays,
    reads: sum.reads, acc: sum.acc, vocab: sum.vocab, redbook: sum.redbook, train: sum.train,
    recent, reports, speed, lastActive: sum.lastActive, generatedAt: nowIso(),
    wordbrain: vocabSummary(vst),
    book: book || null,
  };
}

async function readPublishedArticles(req, env) {
  const p = new URL(req.url).pathname;
    const res = await env.ASSETS.fetch(req);
    try {
      const map = await env.DB.get('pubmap', 'json');
      if (!map || !Object.keys(map).length) return res;
      const data = await res.json();
      (data.articles || []).forEach(a => { if (map[a.id]) a.status = map[a.id]; });
      /* 분할본은 ?v= 로 버전이 붙어 오므로 오버라이드 뒤에도 캐시를 허용한다.
         전체본(관리·검수용)은 항상 최신이어야 하니 캐시하지 않는다. */
      const cacheable = p !== '/articles.json';
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': cacheable ? 'public, max-age=604800' : 'no-store',
        },
      });
    } catch (e) { return env.ASSETS.fetch(req); }
}

export default {
  async scheduled(event, env, ctx) {
    /* 크론은 문자열로 가른다 — 모르는 크론이 전부 백업으로 도는 사고를 막는다(설계안 §7-5 #11).
       12:00 UTC(21:00 KST) 밤 9시 물주기 푸시(내신 몫도 함께 본다 — 워드브레인이 비어도 시험 범위가 남았으면 부른다) ·
       18:00 UTC 일일 백업 · 18:10 UTC 하루브레인 주간 익명 집계(백업 직후) */
    switch (event.cron) {
      case '0 12 * * *': ctx.waitUntil(sendNightPushes({ store: vocabStore(env), push: vocabPushEnv(env), naesin: naesinStore(env), hanja: hanjaStore(env) })); break;
      /* 22:00 UTC(07:00 KST) — 발행일이 된 브레인레터 호의 "새 호 도착" 알림(즉시 발행분은 발행 라우트가 그 자리에서 보낸다) */
      case '0 22 * * *': ctx.waitUntil(pushDueIssues({ store: letterStore(env), push: vocabPushEnv(env) })); break;
      /* 09:00 UTC(18:00 KST) — 청크브레인 가족 링크에 「오늘 복습할 글이 있어요」. 저녁밥 무렵이라 부모가 폰을 본다 */
      case '0 9 * * *': ctx.waitUntil(pushDueChunk({ store: chunkStore(env), push: vocabPushEnv(env) })); break;
      case '10 18 * * *': ctx.waitUntil(weeklyAgg(haruStore(env), Date.now())); break;
      case '0 18 * * *':
      default: ctx.waitUntil(snapshotBackup(env));
    }
  },

  async fetch(req, env, cfctx) {
    const url = new URL(req.url);
    const p = url.pathname;

    /* 공유 학생 코드 화면은 그대로 쓰고 탐구브레인 연동일 때만 설치 정보를 바꾼다. */
    if (p === '/' && req.method === 'GET' && url.searchParams.get('app') === 'naesin-tg') {
      const asset = await env.ASSETS.fetch(new Request(url.origin + '/'));
      if (!asset.ok) return asset;
      const html = (await asset.text())
        .replace(/<title>[^<]*<\/title>/, '<title>WB 탐구브레인 · 학생 연동</title>')
        .replace(/(<link rel="manifest" href=")[^"]+/, '$1/naesin-tg/manifest.webmanifest')
        .replace(/(<link rel="apple-touch-icon" href=")[^"]+/, '$1/naesin-tg/apple-touch-icon.png')
        .replace(/(<meta name="theme-color" content=")[^"]+/, '$1#2a3b2e')
        .replace(/(<meta name="apple-mobile-web-app-title" content=")[^"]+/, '$1탐구브레인');
      const headers = new Headers(asset.headers);
      for (const name of ['Content-Length', 'Content-Encoding', 'ETag', 'Last-Modified']) headers.delete(name);
      headers.set('Cache-Control', 'no-store');
      return new Response(html, { status: asset.status, headers });
    }

    if (p === '/mcp') return serveReadingMcp(req, env, {
      app:'wb-reading', prefix:'rdr_', tool:'wb_reading_status', description:'현재 지문 건수',
      async summary(bindings) {
        const response = await readPublishedArticles(
          new Request('https://wb-reading.whdudwns33.workers.dev/articles.json'), bindings);
        if (!response.ok) return {status:'unavailable'};
        const data = await response.json();
        return Array.isArray(data.articles) ? {articles_count:data.articles.length} : {status:'unavailable'};
      },
    });

    if (p === '/naesin-tg/mcp') return serveReadingMcp(req, env, {
      app:'naesin-tg', prefix:'tgr_', tool:'naesin_tg_status', description:'현재 문제지 건수',
      async summary(bindings) {
        const ids = await naesinTgStore(bindings).getSheetIds();
        return {sheets_count: Array.isArray(ids) ? ids.length : 0};
      },
    });

    /* 발행 오버라이드 — 전체본과 학년대별 분할본 모두에 같은 규칙을 적용한다.
       분할본만 빼먹으면 강사가 '초안으로 내리기'를 눌러도 학생 화면에서 안 사라진다. */
    if (/^\/articles(-L[1-4])?\.json$/.test(p)) return readPublishedArticles(req, env);

    /* 한자 카드도 같은 규칙을 받아야 한다. 이 파일은 빌드 때 미리 계산해 두는데,
       강사가 '초안으로 내리기'를 누른 뒤에도 그 지문의 낱말이 카드에 남아 있으면
       내린 내용이 학생에게 계속 보인다. 낱말마다 붙은 aid로 걸러 낸다. */
    if (p === '/hanja.json') {
      const res = await env.ASSETS.fetch(req);
      try {
        const map = await env.DB.get('pubmap', 'json');
        const down = map ? new Set(Object.keys(map).filter(k => map[k] !== 'published')) : null;
        if (!down || !down.size) return res;
        const data = await res.json();
        data.families = (data.families || [])
          .map(f => ({ ...f, words: (f.words || []).filter(w => !down.has(w.aid)) }))
          .filter(f => f.words.length >= 2); /* 낱말 1개짜리는 '같은 한자를 쓰는 낱말' 카드가 안 된다 */
        return new Response(JSON.stringify(data), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=604800',
          },
        });
      } catch (e) { return env.ASSETS.fetch(req); }
    }

    /* 버전 — 앱이 이것만 캐시 없이 받는다. 발행 상태가 바뀌면 값도 바뀌어야
       학생 기기의 캐시가 갱신된다. */
    if (p === '/version.json') {
      const res = await env.ASSETS.fetch(req);
      try {
        const base = (await res.json()).v || '0';
        const map = (await env.DB.get('pubmap', 'json')) || {};
        const keys = Object.keys(map).sort();
        if (!keys.length) return json(200, { v: base });
        let h = 0;
        for (const k of keys) { const s2 = k + ':' + map[k]; for (let i = 0; i < s2.length; i++) h = (h * 31 + s2.charCodeAt(i)) | 0; }
        return json(200, { v: base + '-' + Math.abs(h).toString(36) });
      } catch (e) { return env.ASSETS.fetch(req); }
    }

    /* 교재 코칭 원문은 직접 열 수 없다 — WB가 쓴 글이라, 학부모는 자기 아이 링크로만,
       강사는 로그인해서만 본다. 서버·워커는 이 파일을 내부에서 읽어 쓴다. */
    if (p === '/textbook.json') return json(404, { error: 'not found' });

    /* 브레인레터 글꼴 조각 — _headers 의 /letter/* no-store 는 화면·코드가 늘 최신이어야 해서인데, 글꼴 조각은 경로에
       판(sans-v39/)이 박혀 있어 내용이 바뀌면 주소가 바뀐다. 오래 캐시해야 호를 열 때마다 수백 KB 를 다시 받지 않는다.
       _headers 는 같은 헤더를 합치므로(no-store, public…) 여기서 통째로 바꾼다 — wrangler.toml run_worker_first 에 이 경로가 있어야 워커가 돈다.
       fonts.css 는 판이 바뀌면 내용이 바뀌므로 그대로 no-store 로 둔다(woff2 만). */
    if (p.startsWith('/letter/fonts/') && p.endsWith('.woff2')) {
      const res = await env.ASSETS.fetch(req);
      if (res.status !== 200) return res;
      const h = new Headers(res.headers); h.set('Cache-Control', 'public, max-age=31536000, immutable');
      return new Response(res.body, { status: 200, headers: h });
    }

    if (!p.startsWith('/api/')) {
      /* 정적 자산 (학생 앱 + /admin) */
      return env.ASSETS.fetch(req);
    }

    try {
      /* ai: AI 연상을 쓸 수 있는지. 키가 없으면 앱이 「AI 연상 만들기」 버튼을 감춘다 —
         눌러도 안 되는 버튼은 학생에게 앱이 고장 난 것처럼 보인다.
         키를 넣으면 다음 접속부터 버튼이 저절로 돌아온다. 값이 아니라 있고 없음만 알린다. */
      if (p === '/api/health') return json(200, { ok: true, service: 'wb-reading', runtime: 'workers', time: nowIso(), ai: !!env.ANTHROPIC_API_KEY });

      if (p === '/api/portal/family-link') {
        const out = await handlePortalFamilyLink({ method: req.method,
          authorization: req.headers.get('authorization'), secret: env.WB_PARENT_PORTAL_LINK_SECRET,
          getBody: () => readPortalLinkBody(req), store: portalFamilyStore(env) });
        return json(out.status, out.body);
      }

      /* 발행 상태 맵 — 공개 읽기 (지문 발행 여부는 민감정보가 아님, 운영 루틴이 git 반영에 사용) */
      if (p === '/api/pub' && req.method === 'GET') {
        const map = await env.DB.get('pubmap', 'json');
        return json(200, { map: map || {} });
      }

      /* 학생 연동은 '요청 → 강사 승인' 두 단계다.
         코드가 이 앱의 유일한 자격 증명이라, 코드만 알면 남의 기록을 볼 수 있었다.
         승인 단계를 두면 친구 코드를 찍어 봐도 강사가 눌러 주지 않는 한 열리지 않는다.
         승인은 기기 1대에 한 번뿐이고, 그 뒤로는 저장된 토큰으로 자동 연결된다. */
      if (p === '/api/login' && req.method === 'POST') {
        if (await rlBlocked(env, req, 'stu')) return json(429, { error: '시도가 너무 많아요. 15분 뒤 다시 해 주세요.' });
        const { code, device } = await req.json();
        const stu = code && await env.DB.get('student:' + String(code).trim(), 'json');
        if (!stu) { await rlFail(env, req, 'stu'); return json(401, { error: '등록되지 않은 학생 코드예요. 선생님께 확인해 주세요.' }); }
        const nonce = crypto.randomUUID().replace(/-/g, '');
        await env.DB.put('pend:' + nonce, JSON.stringify({
          code: stu.code, name: stu.name, cls: stu.cls || '', grade: stu.grade || '',
          device: String(device || '').slice(0, 40), at: nowIso(), state: 'waiting',
        }), { expirationTtl: PEND_TTL_S });
        return json(200, { pending: true, nonce, name: stu.name });
      }

      /* 앱이 승인 여부를 물어본다 (몇 초마다). 승인된 순간에만 토큰을 내준다. */
      if (p === '/api/login/status' && req.method === 'GET') {
        const nonce = url.searchParams.get('n') || '';
        const rec = /^[a-f0-9]{32}$/.test(nonce) ? await env.DB.get('pend:' + nonce, 'json') : null;
        if (!rec) return json(404, { error: '연동 요청이 만료됐어요. 코드를 다시 입력해 주세요.' });
        if (rec.state === 'denied') { await env.DB.delete('pend:' + nonce); return json(200, { denied: true }); }
        if (rec.state !== 'approved') return json(200, { pending: true, name: rec.name });
        const stu = await env.DB.get('student:' + rec.code, 'json');
        if (!stu) return json(404, { error: '학생 정보를 찾을 수 없어요.' });
        await env.DB.delete('pend:' + nonce);
        return json(200, { token: await newToken(env, stu.code, false), student: stu });
      }

      /* 관리 로그인 — 아이디·비밀번호(ADMIN_ID·ADMIN_PASSWORD) 또는 PIN(ADMIN_PIN). 판정은 admin-auth.mjs 하나, 실패 횟수는 두 갈래를 합쳐 센다 */
      if (p === '/api/admin/login' && req.method === 'POST') {
        if (await rlBlocked(env, req, 'adm')) return json(429, { error: '시도가 너무 많습니다. 15분 뒤 다시 해 주세요.' });
        const login = await checkAdminLogin(await req.json(), env);
        if (!login.ok) { await rlFail(env, req, 'adm'); return json(401, { error: login.error }); }
        return json(200, { token: await newToken(env, '__admin__', true), via: login.via });
      }

      /* 학부모 리포트 — 학생별 열람 토큰으로 접근(로그인 불필요) */
      if (p === '/api/parent/summary' && req.method === 'GET') {
        const t = url.searchParams.get('t') || '';
        const code = /^[A-Za-z0-9]{16,64}$/.test(t) ? await env.DB.get('parent:' + t) : null;
        if (!code) return json(404, { error: '유효하지 않은 링크예요. 학원에 문의해 주세요.' });
        const [stu, st] = await Promise.all([
          env.DB.get('student:' + code, 'json'),
          env.DB.get('state:' + code, 'json'),
        ]);
        if (!stu) return json(404, { error: '학생 정보를 찾을 수 없어요.' });
        const titles = await titleMap(env, url.origin);
        const store = vocabStore(env);
        const [vst, assignRec, tb] = await Promise.all([
          store.getState(code), store.getAssign(code), textbook(env, url.origin),
        ]);
        return json(200, parentSummary(stu, st, titles, vst, coachingCard(tb, stu.book, vst, assignRec)));
      }

      /* 하루브레인 부모 화면 — ptoken 으로만, 로그인 없음 (진로독서 /api/parent/summary 와 같은 자리) */
      if (p === '/api/haru/parent' && req.method === 'GET') {
        const out = await handleHaru({ path: p, method: 'GET', who: null, query: url.searchParams, getBody: () => readJsonBody(req, haruBodyLimit(p)), store: haruStore(env) });
        return json(out.status, out.body);
      }
      /* 브레인레터 무인증 경로 — 가족 링크(parent, 진로독서 학부모 토큰)·가족 알림 구독(parent/push/*)·사진(img/<id>, id 가 곧 열쇠) */
      /* 청크브레인 가족 링크 — 진로독서 학부모 토큰(parent:<t>)으로, 로그인 없음. 라우트 모듈이 토큰을 풀고 apps 게이트를 건다 */
      if (p === '/api/chunk/parent' || p.startsWith('/api/chunk/parent/')) {
        if (Number(req.headers.get('content-length') || 0) > 300_000) return json(413, { error: '요청이 너무 커서 받을 수 없어요.' });
        const out = await handleChunk({ path: p, method: req.method, who: null, query: url.searchParams, getBody: () => readJsonBody(req, 300_000), store: chunkStore(env), push: vocabPushEnv(env) });
        return json(out.status, out.body);
      }
      if (p === '/api/letter/parent' || p.startsWith('/api/letter/parent/') || p.startsWith('/api/letter/img/')) {
        const out = await handleLetter({ path: p, method: req.method, who: null, query: url.searchParams, getBody: () => readJsonBody(req, letterBodyLimit(p)), store: letterStore(env), push: vocabPushEnv(env) });
        if (out.bytes) return new Response(out.bytes, { status: out.status, headers: out.headers });
        return json(out.status, out.body);
      }

      if (p === PAPER_TEACHER_SESSION_PATH) {
        return await handlePaperTeacherSession(req, env.TASK_PAPER_AUTH, koPapers(env, 'wb-naesin-ko-teacher-sessions'));
      }

      let who = await auth(env, req);
      if (!who && /^\/api\/naesin-ko\/admin\/papers(?:\/|$)/.test(p)) {
        const identity = await resolvePaperTeacher(req, env.TASK_PAPER_AUTH, koPapers(env, 'wb-naesin-ko-teacher-sessions'));
        if (identity) {
          if (req.method !== 'GET' && !isPaperTeacherOrigin(req)) return json(403, { error: '요청 출처를 확인해 주세요.' });
          who = { admin: true, staffId: identity.staffId };
        }
      }
      if (!who) return json(401, { error: '로그인이 필요합니다.' });

      /* apps 게이트(기획서 D-6) — who 검증 직후 ★한 곳★. 모든 학생 라우트가 여기를 지난다.
         stu.apps == null → 재원생(전부 허용). 배열이면 그 목록만. 하루브레인 라우터에만 달면 외부 초6 토큰이 세 앱을 연다. */
      if (!who.admin) {
        const stuGate = await env.DB.get('student:' + who.code, 'json');
        if (!allowedApp(stuGate, isKoPaperPath(p)?'naesin-ko':appOfPath(p))) return json(403, { error: '이 앱의 이용 대상이 아니에요.' });
      }
      /* 토큰 재발급 — 승인 없이. 구 토큰은 만료 시각까지 그대로 유효하다(TTL 30일·refresh 없음이면 9/12 발급이 10/12에 반 전원 만료) */
      if (p === '/api/token/refresh' && req.method === 'POST') {
        return json(200, { token: await newToken(env, who.code, who.admin), exp: new Date(Date.now() + TOKEN_TTL_S * 1000).toISOString() });
      }

      /* 하루브레인 (/api/haru/*) — 인증만 공유, 저장·라우트는 격리. 정답은 /answer 응답에만 나간다. */
      if (p.startsWith('/api/haru/')) {
        const len = Number(req.headers.get('content-length') || 0);
        if (len > haruBodyLimit(p)) return json(413, { error: '요청이 너무 커서 받을 수 없어요.' });
        const out = await handleHaru({
          path: p, method: req.method, who, query: url.searchParams, getBody: () => readJsonBody(req, haruBodyLimit(p)), store: haruStore(env),
          /* 원자 목록 기본값은 배포본의 haru/atoms.json — KV 에 올린 것이 있으면 그것이 이긴다 */
          atomsFallback: async () => { try { return await (await env.ASSETS.fetch(new Request(url.origin + '/haru/atoms.json'))).json(); } catch (e) { return null; } },
          randomToken: () => crypto.randomUUID().replace(/-/g, ''),
        });
        return json(out.status, out.body);
      }

      /* 어휘브레인 (/api/hanja/*) — 인증만 공유, 저장·라우트는 격리. 단어장은 KV(hanja:book:*)에만 산다 */
      if (p.startsWith('/api/hanja/')) {
        const len = Number(req.headers.get('content-length') || 0);
        if (len > hanjaBodyLimit(p)) return json(413, { error: '요청이 너무 커서 받을 수 없어요.' });
        const out = await handleHanja({ path: p, method: req.method, who, query: url.searchParams, getBody: () => readJsonBody(req, hanjaBodyLimit(p)), store: hanjaStore(env), push: vocabPushEnv(env) });
        return json(out.status, out.body);
      }

      /* 브레인레터 (/api/letter/*) — 인증만 공유, 저장·라우트는 격리. AI 초안은 관리자만, 하루 한도는 letter:aiuse 장부 */
      if (p.startsWith('/api/letter/')) {
        const len = Number(req.headers.get('content-length') || 0);
        if (len > letterBodyLimit(p)) return json(413, { error: '요청이 너무 커서 받을 수 없어요.' });
        const out = await handleLetter({
          path: p, method: req.method, who, query: url.searchParams, getBody: () => readJsonBody(req, letterBodyLimit(p)), store: letterStore(env), origin: url.origin,
          ai: { apiKey: env.ANTHROPIC_API_KEY || '', model: env.LETTER_AI_MODEL || '', env, imageKey: env.GEMINI_API_KEY || '', imageModel: env.LETTER_IMAGE_MODEL || '' },
          push: vocabPushEnv(env),
          /* 발행 즉시 알림은 응답 뒤에 이어서 보낸다 — 구독자 수만큼 걸리는 일을 원장이 기다리지 않게 */
          after: (pr) => { if (cfctx && cfctx.waitUntil) cfctx.waitUntil(pr); else pr.catch(() => {}); },
          randomToken: () => crypto.randomUUID().replace(/-/g, ''),
        });
        return json(out.status, out.body);
      }

      /* 워드브레인 (/api/vocab/*) — 인증만 공유, 저장·라우트는 격리 */
      if (p.startsWith('/api/vocab/')) {
        const out = await handleVocab({
          path: p, method: req.method, who,
          getBody: () => req.json(), store: vocabStore(env),
          ai: { apiKey: env.ANTHROPIC_API_KEY || '', model: env.VOCAB_AI_MODEL || '', env: env },
          push: vocabPushEnv(env),
        });
        return json(out.status, out.body);
      }

      /* 내신 (/api/naesin/*) — 인증만 공유, 저장·라우트는 격리 (vocab 선례).
         json()이 모든 응답에 no-store를 붙인다 — 기획서 §10-3. */
      if (p.startsWith('/api/naesin/')) {
        /* 몸통을 읽기 전에 content-length 로 거른다 — 팩은 4.5MB, 나머지는 300KB.
           길이 헤더가 없거나 작게 적혔어도 getBody 의 스트림 검사가 같은 상한을 적용한다. */
        const len = Number(req.headers.get('content-length') || 0);
        if (len > naesinBodyLimit(p)) return json(413, { error: '요청이 너무 커서 받을 수 없어요.' });
        const ctx = {
          path: p, method: req.method, who, query: url.searchParams,
          getBody: () => readJsonBody(req, naesinBodyLimit(p)), store: naesinStore(env),
        };
        /* 팩 제작 스튜디오가 먼저 본다 — 자기 경로가 아니면 null 을 돌려 다음 라우터로 넘긴다 */
        const st = await handleStudio({
          ...ctx,
          ai: { apiKey: env.ANTHROPIC_API_KEY || '', model: env.NAESIN_AI_MODEL || '', env },
        });
        if (st) return json(st.status, st.body);
        const out = await handleNaesin(ctx);
        return json(out.status, out.body);
      }

      /* 청크브레인 (/api/chunk/*) — 인증만 공유, 저장·라우트는 격리. 학생 기록 하나와 관리용 요약뿐이다. */
      if (p.startsWith('/api/chunk/')) {
        const len = Number(req.headers.get('content-length') || 0);
        if (len > 300_000) return json(413, { error: '요청이 너무 커서 받을 수 없어요.' });
        const out = await handleChunk({ path: p, method: req.method, who, getBody: () => readJsonBody(req, 300_000), store: chunkStore(env) });
        return json(out.status, out.body);
      }

      /* 국어브레인 (/api/naesin-ko/*) — 같은 격리 원칙, 저장소만 naesinko: */
      if (p.startsWith('/api/naesin-ko/')) {
        const len = Number(req.headers.get('content-length') || 0);
        if (len > naesinKoBodyLimit(p)) return json(413, { error: '요청이 너무 커서 받을 수 없어요.' });
        const ctx = {path:p,method:req.method,who,query:url.searchParams,
          getBody:()=>readJsonBody(req,naesinKoBodyLimit(p)),store:naesinKoStore(env)};
        const out = isKoPaperPath(p) ? await handleKoPapers({...ctx,papers:koPapers(env)}) : await handleNaesinKo(ctx);
        return json(out.status, out.body);
      }

      /* 탐구브레인 (/api/naesin-tg/*) — 사회·과학 내신. 같은 격리 원칙, 저장소만 naesintg: */
      if (p.startsWith('/api/naesin-tg/')) {
        const len = Number(req.headers.get('content-length') || 0);
        if (len > naesinTgBodyLimit(p)) return json(413, { error: '요청이 너무 커서 받을 수 없어요.' });
        const out = await handleNaesinTg({
          path: p, method: req.method, who, query: url.searchParams,
          getBody: () => readJsonBody(req, naesinTgBodyLimit(p)), store: naesinTgStore(env),
        });
        return json(out.status, out.body);
      }

      if (p === '/api/pull' && req.method === 'GET' && !who.admin) {
        const st = await env.DB.get('state:' + who.code, 'json');
        const stu = await env.DB.get('student:' + who.code, 'json');
        return json(200, { state: st ? st.state : null, updatedAt: st ? st.updatedAt : null, level: stu ? stu.level : null, name: stu ? stu.name : null });
      }
      if (p === '/api/state' && req.method === 'PUT' && !who.admin) {
        const { state } = await req.json();
        if (!state || typeof state !== 'object') return json(400, { error: 'state 필요' });
        const raw = JSON.stringify({ state, updatedAt: nowIso() });
        if (raw.length > STATE_MAX_BYTES) return json(413, { error: '기록이 너무 커서 저장할 수 없어요.' });
        await env.DB.put('state:' + who.code, raw);
        return json(200, { ok: true, updatedAt: JSON.parse(raw).updatedAt });
      }

      /* 우리 반 리그 — 같은 반 학생의 스트릭·주간 완료만 (정답률 등 성적은 비공개) */
      if (p === '/api/league' && req.method === 'GET' && !who.admin) {
        const me = await env.DB.get('student:' + who.code, 'json');
        if (!me || !me.cls) return json(200, { cls: '', members: [] });
        const codes = (await kvListAll(env, 'student:')).map(k => k.slice('student:'.length));
        const members = [];
        for (const c of codes) {
          const stu = await env.DB.get('student:' + c, 'json');
          if (!stu || stu.cls !== me.cls) continue;
          const st = await env.DB.get('state:' + c, 'json');
          const s = summarize(c, stu, st);
          members.push({ name: stu.name, me: c === who.code, streak: s.streak, week: s.week, today: s.today });
        }
        members.sort((a, b) => b.streak - a.streak || b.week - a.week || (b.today ? 1 : 0) - (a.today ? 1 : 0));
        return json(200, { cls: me.cls, members });
      }

      if (!who.admin) return json(403, { error: '권한이 없습니다.' });

      /* 학부모 주간 메시지 일괄 생성 — 연동 학생마다 링크 포함 발송 문구 */
      if (p === '/api/admin/parent-messages' && req.method === 'GET') {
        const codes = (await kvListAll(env, 'student:')).map(k => k.slice('student:'.length));
        const messages = [];
        for (const c of codes) {
          const stu = await env.DB.get('student:' + c, 'json');
          if (!stu || !stu.name) continue;
          const st = await env.DB.get('state:' + c, 'json');
          if (!st) continue; /* 앱 연동 학생만 */
          if (!stu.ptoken) {
            const t = crypto.randomUUID().replace(/-/g, '');
            stu.ptoken = t;
            await env.DB.put('parent:' + t, stu.code);
            await env.DB.put('student:' + stu.code, JSON.stringify(stu));
          }
          const s = summarize(c, stu, st);
          messages.push({
            code: c, name: stu.name, cls: stu.cls || '',
            text: `[WB 진로독서] ${stu.name} 학생 주간 리포트입니다.\n이번 주 ${s.week}회 완독 · ${s.streak}일 연속 읽는 중${s.acc != null ? ` · 문제 정답률 ${s.acc}%` : ''}입니다.\n자세한 내용: ${url.origin}/parent.html?t=${stu.ptoken}\n— WB 독해력학원 · 웩슬러브레인센터`,
          });
        }
        return json(200, { messages });
      }

      if (p === '/api/admin/overview' && req.method === 'GET') {
        const codes = new Set();
        for (const prefix of ['student:', 'state:']) {
          (await kvListAll(env, prefix)).forEach(k => codes.add(k.slice(prefix.length)));
        }
        const students = [];
        for (const code of codes) {
          const [stu, st] = await Promise.all([
            env.DB.get('student:' + code, 'json'),
            env.DB.get('state:' + code, 'json'),
          ]);
          students.push(summarize(code, stu, st));
        }
        return json(200, { students, time: nowIso() });
      }
      if (p === '/api/admin/students' && req.method === 'POST') {
        const { code, name, grade, cls, level } = await req.json();
        const c = String(code || '').trim();
        if (!/^[A-Za-z0-9-]{3,20}$/.test(c)) return json(400, { error: '학생 코드는 영문/숫자 3~20자' });
        /* 'default' 는 내신 반 공통 배정의 scope 키 — 학생 코드로 쓰면 개별 배정과 한 키를 두고 싸운다 */
        if (isReservedCode(c)) return json(400, { error: "'default'는 반 공통 배정에 쓰는 예약어라 학생 코드로 쓸 수 없어요." });
        if (!name) return json(400, { error: '이름 필요' });
        const prev = await env.DB.get('student:' + c, 'json');
        const stu = { ...(prev || {}), code: c, name, grade: grade || '', cls: cls || '', level: level || '', createdAt: prev?.createdAt || nowIso() };
        await env.DB.put('student:' + c, JSON.stringify(stu));
        return json(200, { ok: true, student: stu });
      }
      /* 반 하나를 등록하려면 폼을 사람 수만큼 채워야 했다 — 명단을 그대로 붙여넣게 한다 */
      if (p === '/api/admin/students/bulk' && req.method === 'POST') {
        const { text, cls, grade, level, prefix, dryRun } = await req.json();
        const existing = (await kvListAll(env, 'student:')).map(k => k.slice('student:'.length));
        const { rows, errors } = dropReservedRows(parseRoster(text, { cls, grade, level, prefix, existing }));
        if (dryRun) return json(200, { rows, errors, dryRun: true });
        let created = 0, updated = 0;
        for (const r of rows) {
          /* 기존 값을 펼쳐서 덮어쓴다 — 통째로 새로 만들면 학부모 토큰·교재 진도가 조용히 지워진다 */
          const prev = await env.DB.get('student:' + r.code, 'json');
          if (prev) updated += 1; else created += 1;
          await env.DB.put('student:' + r.code, JSON.stringify({ ...(prev || {}), code: r.code, name: r.name,
            grade: r.grade, cls: r.cls, level: r.level, createdAt: prev?.createdAt || nowIso() }));
        }
        return json(200, { ok: true, created, updated, rows, errors });
      }
      /* 승인 대기 줄 — 강사가 관리 웹에서 보고 누른다 */
      if (p === '/api/admin/pending' && req.method === 'GET') {
        const list = await env.DB.list({ prefix: 'pend:' });
        const items = [];
        for (const k of list.keys) {
          const rec = await env.DB.get(k.name, 'json');
          if (rec && rec.state === 'waiting') items.push({ ...rec, nonce: k.name.slice(5) });
        }
        items.sort((a, b) => (a.at < b.at ? 1 : -1));
        return json(200, { pending: items });
      }
      if (p === '/api/admin/pending' && req.method === 'POST') {
        const { nonce, action } = await req.json();
        if (!/^[a-f0-9]{32}$/.test(String(nonce || ''))) return json(400, { error: 'nonce 형식 오류' });
        const rec = await env.DB.get('pend:' + nonce, 'json');
        if (!rec) return json(404, { error: '이미 처리됐거나 만료된 요청입니다.' });
        if (action === 'deny') {
          rec.state = 'denied';
          await env.DB.put('pend:' + nonce, JSON.stringify(rec), { expirationTtl: 300 });
          return json(200, { ok: true, denied: true });
        }
        rec.state = 'approved';
        await env.DB.put('pend:' + nonce, JSON.stringify(rec), { expirationTtl: PEND_TTL_S });
        return json(200, { ok: true });
      }

      if (p === '/api/admin/level' && req.method === 'POST') {
        const { code, level } = await req.json();
        const stu = await env.DB.get('student:' + code, 'json');
        if (!stu) return json(404, { error: '학생 없음' });
        if (!['L1', 'L2', 'L3', 'L4'].includes(level)) return json(400, { error: '과정은 L1/L2/L3/L4' });
        stu.level = level;
        await env.DB.put('student:' + code, JSON.stringify(stu));
        return json(200, { ok: true });
      }

      /* 교재 진도 — 강사가 「초1 6강」을 지정하면 학부모 리포트에 그 주 코칭이 실린다 */
      if (p === '/api/admin/textbook' && req.method === 'GET') {
        return json(200, { books: bookIndex(await textbook(env, url.origin)) });
      }
      /* 교재 원문(코칭) — KV 이전분 관리. GET은 요약만, PUT은 검증 후 저장 + 캐시 갱신 */
      if (p === '/api/admin/textbook-src' && req.method === 'GET') {
        const rec = await env.DB.get('textbook-src', 'json');
        if (!rec) return json(200, { exists: false });
        const sum = sourceSummary(rec.src);
        return json(200, { exists: true, updatedAt: rec.updatedAt || null, version: (rec.src && rec.src.version) || null, books: sum.books });
      }
      if (p === '/api/admin/textbook-src' && req.method === 'PUT') {
        const src = await req.json();
        const sum = sourceSummary(src);
        if (sum.errors.length) return json(400, { error: '원문 검증 실패', details: sum.errors.slice(0, 10) });
        if (JSON.stringify(src).length > 5_000_000) return json(413, { error: '원문이 너무 커요 (5MB 이내).' });
        const rec = { src, updatedAt: nowIso() };
        await env.DB.put('textbook-src', JSON.stringify(rec));
        TB_CACHE = { t: 0, data: null };
        return json(200, { ok: true, updatedAt: rec.updatedAt, version: src.version || null, books: sum.books });
      }
      if (p === '/api/admin/book' && req.method === 'POST') {
        const { code, bookId, lesson } = await req.json();
        const stu = await env.DB.get('student:' + code, 'json');
        if (!stu) return json(404, { error: '학생 없음' });
        if (!bookId) {
          delete stu.book;
          await env.DB.put('student:' + code, JSON.stringify(stu));
          return json(200, { ok: true, book: null });
        }
        const v = validProgress(await textbook(env, url.origin), bookId, lesson);
        if (!v.ok) return json(400, { error: v.error });
        stu.book = { bookId, lesson: v.lesson.lesson, at: nowIso() };
        await env.DB.put('student:' + code, JSON.stringify(stu));
        return json(200, { ok: true, book: stu.book });
      }

      /* 교재 한 권을 통째로 열고 닫는다 — 강 번호가 아니라 confirm-all이라 아래 규칙과 겹치지 않는다 */
      const mAll = p.match(/^\/api\/admin\/textbook\/([A-Za-z0-9-]{1,40})\/confirm-all$/);
      if (mAll && req.method === 'POST') {
        const book = findBook(await textbookRaw(env, url.origin), mAll[1]);
        if (!book) return json(404, { error: '없는 교재예요.' });
        const { confirmed } = await req.json();
        const ov = (await env.DB.get('textbook', 'json')) || {};
        const plan = confirmAllPlan(book, ov, !!confirmed);
        const at = nowIso();
        for (const e of plan.entries) ov[e.key] = { ...e.value, at };
        if (plan.entries.length) await env.DB.put('textbook', JSON.stringify(ov));
        return json(200, { ok: true, confirmed: !!confirmed, done: plan.done, skipped: plan.skipped, blocked: plan.blocked });
      }

      /* 강사 검수 — 강 하나의 낱말을 통째로 저장한다 */
      const mLesson = p.match(/^\/api\/admin\/textbook\/([A-Za-z0-9-]{1,40})\/(\d{1,3})$/);
      if (mLesson && req.method === 'GET') {
        const v = validProgress(await textbook(env, url.origin), mLesson[1], mLesson[2]);
        if (!v.ok) return json(404, { error: v.error });
        return json(200, { book: { id: v.book.id, short: v.book.short || v.book.title }, lesson: v.lesson });
      }
      if (mLesson && req.method === 'POST') {
        const bookId = mLesson[1], lessonNo = +mLesson[2];
        const v = validProgress(await textbookRaw(env, url.origin), bookId, lessonNo);
        if (!v.ok) return json(404, { error: v.error });
        const { words, confirmed } = await req.json();
        let list = cleanWords(words);
        if (confirmed) {
          const r = readyToConfirm(list);
          if (!r.ok) return json(400, { error: r.error });
          list = r.words;
        }
        const ov = (await env.DB.get('textbook', 'json')) || {};
        ov[bookId + '#' + lessonNo] = { words: list, confirmed: !!confirmed, at: nowIso() };
        await env.DB.put('textbook', JSON.stringify(ov));
        return json(200, { ok: true, words: list, confirmed: !!confirmed });
      }

      /* 백업: 전체 내려받기 / 자동 스냅샷 목록·내려받기 */
      if (p === '/api/admin/export' && req.method === 'GET') {
        const day = url.searchParams.get('backup');
        if (day) {
          const snap = await env.DB.get('backup:' + day, 'json');
          if (!snap) return json(404, { error: '해당 날짜의 스냅샷이 없습니다.' });
          return json(200, snap);
        }
        return json(200, await fullDump(env));
      }
      if (p === '/api/admin/backups' && req.method === 'GET') {
        const keys = (await kvListAll(env, 'backup:')).sort().reverse();
        return json(200, { backups: keys.map(k => k.slice('backup:'.length)) });
      }
      if (p === '/api/admin/backup-now' && req.method === 'POST') {
        return json(200, { ok: true, day: await snapshotBackup(env) });
      }

      /* 발행 오버라이드: 검수 뷰어의 발행/초안 원클릭 */
      if (p === '/api/admin/pub' && req.method === 'POST') {
        const { id, status } = await req.json();
        if (!id || typeof id !== 'string' || id.length > 64) return json(400, { error: 'id 필요' });
        if (!['published', 'draft'].includes(status)) return json(400, { error: 'status는 published/draft' });
        const map = (await env.DB.get('pubmap', 'json')) || {};
        map[id] = status;
        await env.DB.put('pubmap', JSON.stringify(map));
        return json(200, { ok: true, map });
      }

      /* 학부모 링크 발급/재발급 */
      if (p === '/api/admin/parentlink' && req.method === 'POST') {
        const { code, reset } = await req.json();
        const stu = await env.DB.get('student:' + code, 'json');
        if (!stu) return json(404, { error: '학생 없음' });
        if (stu.ptoken && !reset) return json(200, { ok: true, token: stu.ptoken });
        if (stu.ptoken) await env.DB.delete('parent:' + stu.ptoken);
        const t = crypto.randomUUID().replace(/-/g, '');
        stu.ptoken = t;
        await env.DB.put('parent:' + t, stu.code);
        await env.DB.put('student:' + stu.code, JSON.stringify(stu));
        return json(200, { ok: true, token: t });
      }

      /* 퇴원 처리 — 학생이 남긴 것을 한 번에 지운다.
         지울 것을 하나라도 빠뜨리면, 같은 코드로 새 학생을 등록했을 때 앞 학생의
         기록이 그대로 따라온다. 학생 정보·학습 기록·워드브레인·내신브레인(기록·개별 시험 배정)·
         학부모 링크·발급된 기기 토큰·승인 대기 줄까지 모두 포함한다. */
      if (p === '/api/admin/students' && req.method === 'DELETE') {
        const { code } = await req.json();
        const c = String(code || '').trim();
        if (!/^[A-Za-z0-9-]{3,20}$/.test(c)) return json(400, { error: '학생 코드 형식이 아닙니다' });
        const stu = await env.DB.get('student:' + c, 'json');
        if (!stu) return json(404, { error: '학생 없음' });

        const removed = [];
        const drop = async (k) => { await env.DB.delete(k); removed.push(k); };

        if (stu.ptoken) await drop('parent:' + stu.ptoken);
        await drop('state:' + c);
        await drop('vocab:state:' + c);
        await drop('vocab:push:' + c);
        /* 내신브레인 — 학습 기록과 이 학생만의 시험 배정. 배정이 남으면 같은 코드의 새 학생이
           앞 학생의 시험 범위(팩)를 그대로 받는다. 반 공통(default)·팩은 학생 것이 아니라 그대로 둔다. */
        await drop('naesin:state:' + c);
        await drop('naesin:exam:' + c);
        /* 시험 결과도 이 학생 것이다 — 남으면 같은 코드의 새 학생 화면에 앞 학생 점수가 뜨고,
           원내 성과 분석에도 퇴원생이 계속 섞인다. 키가 코드로 시작하니 접두로 훑는다. */
        for (const k of await kvListAll(env, 'naesin:result:' + c + ':')) await drop(k);
        /* 교과서 지정표는 맵 **한 레코드**라 키 하나를 지우는 방식으로 닿지 않는다 — 안 지우면
           퇴원생이 '교과서별 자료 준비' 조합에 계속 끼어 수집 순서를 흔든다(유령 학생). */
        {
          const books = await env.DB.get('naesin:books', 'json');
          if (books && typeof books === 'object' && c in books) {
            delete books[c];
            await env.DB.put('naesin:books', JSON.stringify(books));
            /* removed 는 지운 키 목록이다(개수가 아니다) — 이 맵은 키를 지우는 게 아니라
               한 칸만 비우므로 무엇을 비웠는지 적는다. */
            removed.push('naesin:books/' + c);
          }
        }
        /* 문항 신고는 팩 정오표라 남긴다 — 학생이 떠나도 그 문항의 오류는 그대로다.
           다만 누가 올렸는지는 지운다(퇴원생 식별 정보를 팩 자료에 남길 이유가 없다). */
        for (const k of await kvListAll(env, 'naesin:report:')) {
          const list = await env.DB.get(k, 'json');
          if (!Array.isArray(list) || !list.some((r) => r && r.code === c)) continue;
          await env.DB.put(k, JSON.stringify(list.map((r) => (r && r.code === c ? { ...r, code: '' } : r))));
        }
        /* 국어브레인 — 요약·서술형 제출·오버레이가 state 와 다른 키에 있어 하나씩 지운다
           (국어 기획서 §8 저장 예산·§10-7). 남으면 퇴원생의 학습 기록과 서술형 답안이 그대로 있고,
           라이선스(재원생 한정)와 개인정보 보관 기간 양쪽에 걸린다. */
        await drop('naesinko:state:' + c);
        await drop('naesinko:summary:' + c);
        await drop('naesinko:review:' + c);
        await drop('naesinko:exam:' + c);
        await drop('naesinko:overlay:' + c);
        if (env.NAESIN_KO_PAPERS) await koPapers(env)('dropStudent',{student:c});
        /* 탐구브레인 — 풀이 기록(서술형 답안 포함)과 이 학생만의 시험 배정 */
        await drop('naesintg:state:' + c);
        await drop('naesintg:exam:' + c);

        /* 하루브레인 — 정확 접두 4계열(state·mock·paper·parent). 대응표(haru:paperkey:*)는 학생 것이 아니라 그대로 둔다. */
        await dropStudentHaru(haruStore(env), c);
        await dropStudentChunk(chunkStore(env), c, stu.ptoken);
        removed.push('haru:state:' + c, 'haru:mock:' + c, 'haru:paper:' + c);
        /* 어휘브레인 — 기록·요약·배정·알림 구독·개인 단원 지정. 단어장·획순 사전은 학생 것이 아니라 둔다 */
        await dropStudentHanja(hanjaStore(env), c);
        removed.push('hanja:state:' + c, 'hanja:summary:' + c, 'hanja:assign:' + c, 'hanja:push:' + c);
        /* 브레인레터 — 열람·문제 기록 한 키. 호는 학생 것이 아니라 그대로 둔다 */
        await dropStudentLetter(letterStore(env), c, stu.ptoken);
        removed.push('letter:state:' + c, 'letter:push:s:' + c);

        /* 기기 토큰은 토큰 값으로 저장돼 코드로 찾을 수 없다 — 전부 훑어 이 학생 것만 지운다.
           남겨 두면 그 기기는 삭제 뒤에도 계속 로그인된 상태로 남는다. */
        for (const k of await kvListAll(env, 'token:')) {
          const rec = await env.DB.get(k, 'json');
          if (rec && rec.code === c) await drop(k);
        }
        /* 승인 대기 중이던 요청도 함께 (남으면 지운 학생이 승인 줄에 계속 뜬다) */
        for (const k of await kvListAll(env, 'pend:')) {
          const rec = await env.DB.get(k, 'json');
          if (rec && rec.code === c) await drop(k);
        }
        await drop('student:' + c);
        return json(200, { ok: true, code: c, name: stu.name, removed: removed.length });
      }

      const m = p.match(/^\/api\/admin\/student\/([A-Za-z0-9-]+)$/);
      if (m && req.method === 'GET') {
        const [stu, st] = await Promise.all([
          env.DB.get('student:' + m[1], 'json'),
          env.DB.get('state:' + m[1], 'json'),
        ]);
        /* 없는 학생이면 200에 student:null 을 주지 않는다 — 관리 화면이 그걸 받아
           상세 창을 열다 이름에서 터진다. 다른 창에서 방금 퇴원 처리한 학생을
           누르면 실제로 일어난다. */
        if (!stu) return json(404, { error: '학생 없음' });
        return json(200, { summary: summarize(m[1], stu, st), student: stu, state: st ? st.state : null, updatedAt: st ? st.updatedAt : null });
      }
      return json(404, { error: 'unknown api' });
    } catch (e) {
      if (e && e.status === 413) return json(413, { error: '요청이 너무 커서 받을 수 없어요.' });
      /* 파싱 예외에는 요청·저장 원문이 섞일 수 있어 응답에 싣지 않는다. */
      return json(500, { error: '서버 오류' });
    }
  },
};
