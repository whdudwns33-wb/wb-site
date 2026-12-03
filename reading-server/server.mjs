'use strict';
/* WB 진로독서 백엔드 — 학생 동기화 API + 관리 웹 + 학생 앱 서빙 (Node 22 무의존성)
   실행: node reading-server/server.mjs   (기본 http://localhost:8890)
   환경: PORT, ADMIN_PIN 또는 ADMIN_ID·ADMIN_PASSWORD(관리 로그인 — 둘 다 없으면 뜨지 않는다), DATA_DIR,
         GEMINI_API_KEY(브레인레터 AI 삽화, 선택) */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { load, persist, persistAuth, persistNaesinStates, persistStudentAdmin, persistNaesinPack, deleteStudent, getDb, listBackups, getBackup, snapshotNow, naesinSnapshot, importSnapshot, importSections, snapshotBody } from './store.mjs';
import { handleVocab, sendNightPushes, vocabSummary } from './vocab-api.mjs';
import { handleNaesin, isReservedCode, dropReservedRows, naesinBodyLimit, resolveExam } from './naesin-api.mjs';
import { handleStudio } from './naesin-studio.mjs';
import PACKCHECK from '../naesin/pack-check.js';
import { handleHaru, haruBodyLimit, allowedApp, appOfPath, dumpHaru } from './haru-api.mjs';
import { handleNaesinKo, naesinKoBodyLimit } from './naesin-ko-api.mjs';
import { createKoPaperStore, handleKoPapers, isKoPaperPath } from './naesin-ko-paper.mjs';
import { handleNaesinTg, naesinTgBodyLimit } from './naesin-tg-api.mjs';
import { handleHanja, hanjaBodyLimit, dumpHanja } from './hanja-api.mjs';
import { handleChunk } from './chunk-api.mjs';
import { handleLetter, letterBodyLimit, dumpLetter, pushDueIssues } from './letter-api.mjs';
import { checkAdminLogin } from './admin-auth.mjs';
import { createLocalAdminCredentials } from './local-admin-credentials.mjs';
import { applySecurityHeaders } from './sec-headers.mjs';
import { createInhouseAccess } from './inhouse-access.mjs';
import { readLocalMaterials, readSourceLibrary, readQuestionImage } from './naesin-local-materials.mjs';
import { stampServiceWorker } from './sw-version.mjs';
import { handlePortalFamilyLink, PORTAL_LINK_BODY_LIMIT, withPortalFamilies } from './portal-family.mjs';
import { bookIndex, cleanWords, coachingCard, confirmAllPlan, findBook, readyToConfirm, sourceSummary, validProgress, withOverlay } from './textbook.mjs';
import { parseRoster } from './roster.mjs';
import { createKokoro, speechInput } from './kokoro.mjs';
import { createPreparedAudio } from './prepared-audio.mjs';
import { privatePaths } from './private-paths.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.join(ROOT, '..', 'reading');      // 학생 앱 정적 파일
const VOCAB_DIR = path.join(ROOT, '..', 'vocab');      // 워드브레인 앱 정적 파일
const SHARED_DIR = path.join(ROOT, '..', 'shared');    // 두 앱이 함께 쓰는 파일(voice.js)
const CHUNK_DIR = path.join(ROOT, '..', 'chunk');      // 청크브레인(의미단위 끊어읽기) — 콘텐츠는 자체 창작이라 정적으로 나간다
const AGE_DIR = path.join(ROOT, '..', 'vocab-age'); // 어휘 나이 진단(로그인 없이 열리는 공개 페이지)
const NAESIN_DIR = path.join(ROOT, '..', 'naesin');    // 내신브레인 앱 정적 파일
const HARU_DIR = path.join(ROOT, '..', 'haru');        // 하루브레인 앱 정적 파일 (팩·대응표·플랜은 여기 없다 — db.haru 전용)
const NAESIN_KO_DIR = path.join(ROOT, '..', 'naesin-ko'); // 국어브레인 앱 정적 파일
const NAESIN_TG_DIR = path.join(ROOT, '..', 'naesin-tg'); // 탐구브레인 앱 정적 파일
const HANJA_DIR = path.join(ROOT, '..', 'hanja');      // 어휘브레인 앱 정적 파일 (단어장은 여기 없다 — db.hanja 전용)
const LETTER_DIR = path.join(ROOT, '..', 'letter');     // 브레인레터 앱 정적 파일 (호 본문은 여기 없다 — db.letter 전용, 체험 호는 자체 창작)
const PUB_DIR = path.join(ROOT, 'public');             // 관리 웹
const PORT = +(process.env.PORT || 8890);
/* 관리 로그인에 기본값을 두지 않는다. 저장소가 public 이라 소스에 적은 기본 PIN 은 곧 공개된 관리자
   비밀번호이고, 그 하나로 학생 기록 전체가 열린다. 빠뜨린 채 뜨는 것보다 뜨지 않는 편이 안전하다.
   두 갈래(PIN / 아이디·비밀번호) 중 하나만 있으면 된다 — 판정은 admin-auth.mjs 가 한다. */
const ADMIN_PIN = process.env.ADMIN_PIN || '';
const ADMIN_ID = process.env.ADMIN_ID || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const localAdmin = process.env.WB_ADMIN_CREDENTIAL_FILE ? createLocalAdminCredentials(process.env.WB_ADMIN_CREDENTIAL_FILE) : null;
if (!localAdmin && !ADMIN_PIN && !(ADMIN_ID && ADMIN_PASSWORD)) {
  console.error('관리 로그인이 설정되지 않았습니다. 둘 중 하나를 주세요:');
  console.error('  ADMIN_PIN=<임의의 긴 문자열> node reading-server/server.mjs');
  console.error('  ADMIN_ID=<아이디> ADMIN_PASSWORD=<비밀번호> node reading-server/server.mjs');
  process.exit(1);
}
const TOKEN_TTL = 1000 * 60 * 60 * 24 * 30;            // 30일
/* 관리 전용 모드 — 이 서버를 터널·포트포워딩으로 외부에 열 때 쓴다(docs/로컬-서버-외부공개-터널.md §1-A).
   학생 기록의 정본은 운영 워커의 KV 다. 이 서버는 db.json 이라 둘은 섞이지 않는데, 학생이 어쩌다
   외부 주소를 열어 로그인하면 그 순간부터 같은 학생의 진도가 두 곳에 따로 쌓인다 — 되돌리기 어렵다.
   이전 원내 모드에서 받은 학생 토큰·가족 링크도 이 모드에서는 사용할 수 없다.
   관리 로그인과 관리 화면이 쓰는 공용 모듈(/naesin/gen.js 등)은 그대로 둔다 — 막으면 관리 웹이 깨진다. */
const ADMIN_ONLY = /^(1|true|yes|on)$/i.test(process.env.WB_ADMIN_ONLY || '');
const HOST = process.env.HOST || (ADMIN_ONLY ? '127.0.0.1' : '0.0.0.0');
const INHOUSE_ONLY = /^(1|true|yes|on)$/i.test(process.env.WB_INHOUSE_ONLY || '');
const INHOUSE_SHARED_APIS = new Set(['/api/login', '/api/login/status', '/api/admin/login', '/api/admin/password', '/api/token/refresh',
  '/api/vocab/push/key', '/api/vocab/push/subscribe', '/api/vocab/push/unsubscribe']);
const inhouseAccess = INHOUSE_ONLY ? createInhouseAccess(process.env.WB_INHOUSE_NETWORKS || '') : () => true;
const kokoro = createKokoro(INHOUSE_ONLY ? { python: process.env.WB_KOKORO_PYTHON, home: process.env.WB_KOKORO_HOME } : {});
const preparedAudio = createPreparedAudio({ dir: privatePaths(process.env.DATA_DIR || path.join(ROOT, 'data')).audio, engine: kokoro });
process.on('exit', () => { preparedAudio.close(); kokoro.close(); });
async function refreshAudio() {
  if (!preparedAudio.enabled) return;
  const ids = new Set(), priority = new Set();
  for (const code of Object.keys(db.students)) {
    if (!allowedApp(db.students[code], 'naesin')) continue;
    const { exam } = await resolveExam(naesinStore, code);
    for (const id of exam.packIds || []) ids.add(id);
    const last = naesinStore.getState(code)?.state?.last?.packId;
    if (last) priority.add(last);
  }
  const records = [...ids].sort((a,b) => Number(priority.has(b)) - Number(priority.has(a)))
    .map(id => naesinStore.getPack(id)?.pack).filter(Boolean);
  await preparedAudio.update(records);
}

load();
const db = getDb();
const portalFamilyStore = {
  getFamily: (t) => db.portalFamilies?.[t] || null,
  putFamily: (t, rec) => { db.portalFamilies = db.portalFamilies || {}; db.portalFamilies[t] = rec; return persist(); },
  listFamilyTokens: () => Object.keys(db.portalFamilies || {}),
  getParentCode: (t) => db.parents?.[t] || null,
  putParent: (t, c) => { db.parents = db.parents || {}; db.parents[t] = c; return persist(); },
  getStudent: (c) => db.students[c] || null,
  putStudent: (c, rec) => { db.students[c] = rec; return persist(); },
  listStudentCodes: () => Object.keys(db.students),
};

/* 워드브레인 저장소 어댑터 — db.vocab만 사용 (분리 가능한 격리) */
const vocabPushMap = () => (db.vocab.push = db.vocab.push || {});
const vocabAssignMap = () => (db.vocab.assigns = db.vocab.assigns || {});
const vocabStore = {
  getState: (c) => db.vocab.states[c] || null,
  putState: (c, rec) => { db.vocab.states[c] = rec; persist(); },
  listStateCodes: () => Object.keys(db.vocab.states),
  getStudent: (c) => db.students[c] || null,
  getMnemo: (k) => db.vocab.mnemos[k] || null,
  putMnemo: (k, rec) => { db.vocab.mnemos[k] = rec; persist(); },
  listMnemos: () => Object.values(db.vocab.mnemos),
  getPush: (c) => vocabPushMap()[c] || null,
  putPush: (c, rec) => { vocabPushMap()[c] = rec; persist(); },
  delPush: (c) => { delete vocabPushMap()[c]; persist(); },
  listPushCodes: () => Object.keys(vocabPushMap()),
  getAssign: (c) => vocabAssignMap()[c] || null,
  putAssign: (c, rec) => { vocabAssignMap()[c] = rec; persist(); },
  listAssignCodes: () => Object.keys(vocabAssignMap()),
  /* AI 호출 장부 — 하루치 한 칸. 날짜가 바뀌면 덮어써진다. */
  getUsage: () => db.vocab.usage || null,
  putUsage: (rec) => { db.vocab.usage = rec; persist(); },
  /* 아레나 오늘 판 — 키는 「반|날짜」. 지난 날 것은 쌓이지만 한 줄짜리라 가볍다. */
  getArena: (k) => (db.vocab.arena || {})[k] || null,
  putArena: (k, rec) => { db.vocab.arena = db.vocab.arena || {}; db.vocab.arena[k] = rec; persist(); },
};
/* 내신 저장소 어댑터 — db.naesin만 사용 (vocab과 같은 분리 가능한 격리).
   옛 db.json에는 naesin 칸이 없으므로 첫 접근 때 만들어 준다 — store.mjs를 고치지 않기 위해. */
const naesinRoot = () => {
  db.naesin = db.naesin || { packs: {}, packIds: [], states: {}, exams: {} };
  db.naesin.packs = db.naesin.packs || {};
  db.naesin.packIds = db.naesin.packIds || Object.keys(db.naesin.packs);
  db.naesin.states = db.naesin.states || {};
  db.naesin.exams = db.naesin.exams || {};
  db.naesin.tasks = db.naesin.tasks || {};
  db.naesin.results = db.naesin.results || {};
  db.naesin.reports = db.naesin.reports || {};
  db.naesin.jobs = db.naesin.jobs || {};
  db.naesin.jobSrc = db.naesin.jobSrc || {};
  db.naesin.live = db.naesin.live || {};
  db.naesin.votes = db.naesin.votes || {};
  return db.naesin;
};
const naesinStore = {
  getPack: (id) => naesinRoot().packs[id] || null,
  putPack: (id, rec) => persistNaesinPack(id, rec),
  deletePack: (id) => persistNaesinPack(id, { deleted: true }),
  getPackIds: () => naesinRoot().packIds || null,
  putPackIds: (ids) => {
    const root = naesinRoot();
    if (root.packIds.length === ids.length && root.packIds.every((id, i) => id === ids[i])) return;
    root.packIds = ids; return persist();
  },
  /* 학생 → 교과서 코드 한 칸. 학교를 거치지 않는다 — 학교명은 개인정보 성격이 있고(절대 규칙 1),
     desk 자료원장이 이미 학교↔교과서↔학년↔과를 '구매 범위'로 들고 있어 같은 이름의 다른 사실을
     두 곳에 두면 갈라진다. 학생 레코드가 아니라 내신 전용 자리에 두는 이유는 /api/admin/students
     POST 가 구조분해한 키만 명시 기록해서(server.mjs 의 그 자리), 거기 끼우면 다른 수정 한 번에 날아간다. */
  getBooks: () => naesinRoot().books || null,
  putBooks: (map) => { naesinRoot().books = map; return persistStudentAdmin(); },
  getState: (c) => naesinRoot().states[c] || null,
  putState: (c, rec) => { naesinRoot().states[c] = rec; return persistNaesinStates(); },
  listStateCodes: () => Object.keys(naesinRoot().states),
  getExam: (s) => naesinRoot().exams[s] || null,
  putExam: (s, rec) => { naesinRoot().exams[s] = rec; return persist(); },
  deleteExam: (s) => { delete naesinRoot().exams[s]; return persist(); },
  listExamScopes: () => Object.keys(naesinRoot().exams),
  getTask: (s) => naesinRoot().tasks[s] || null,
  putTask: (s, rec) => { naesinRoot().tasks[s] = rec; return persist(); },
  /* 문항 신고 — 팩별 배열. 학생이 올리고 강사가 처리한다(팩 정오표의 원천) */
  getReports: (id) => naesinRoot().reports[id] || null,
  putReports: (id, list) => { naesinRoot().reports[id] = list; return persist(); },
  /* 팩 제작 AI 추출의 하루 사용 장부(기획서 §13-8) — 학생용 AI 한도와 따로 센다 */
  getAiUse: () => naesinRoot().aiUse || null,
  putAiUse: (rec) => { naesinRoot().aiUse = rec; return persist(); },
  /* 수업 라이브 세션 — 지금 이 단계·투사 문제. 4시간 뒤 만료 판정은 읽는 쪽(naesin-live)이 한다 */
  getLive: (s) => naesinRoot().live[s] || null,
  putLive: (s, rec) => { naesinRoot().live[s] = rec; return persist(); },
  deleteLive: (s) => { delete naesinRoot().live[s]; delete naesinRoot().votes[s]; return persist(); },
  getVotes: (s) => naesinRoot().votes[s] || null,
  putVotes: (s, rec) => { naesinRoot().votes[s] = rec; return persist(); },
  /* 팩 제작 작업 — 초안·검수 상태. 원천 텍스트는 구매 자료라 따로 두고(jobSrc)
     목록 조회가 매번 수 MB를 읽지 않게 한다. 작업을 지우면 원천도 함께 지운다. */
  getJob: (id) => naesinRoot().jobs[id] || null,
  putJob: (id, rec) => { naesinRoot().jobs[id] = rec; return persist(); },
  deleteJob: (id) => { delete naesinRoot().jobs[id]; return persist(); },
  listJobs: () => Object.values(naesinRoot().jobs),
  getJobSrc: (id) => naesinRoot().jobSrc[id] || null,
  putJobSrc: (id, rec) => { naesinRoot().jobSrc[id] = rec; return persist(); },
  deleteJobSrc: (id) => { delete naesinRoot().jobSrc[id]; return persist(); },
  /* 시험 결과 — db.naesin.results[코드][시험일] (워커의 naesin:result:<코드>:<시험일> 과 같은 것).
     학생 칸이 비면 지운다: 퇴원 확인(저장 파일에 코드가 남지 않는가)이 빈 껍데기에 걸리지 않게. */
  getResult: (c, d) => (naesinRoot().results[c] || {})[d] || null,
  putResult: (c, d, rec) => { const R = naesinRoot().results; (R[c] = R[c] || {})[d] = rec; return persist(); },
  deleteResult: (c, d) => {
    const R = naesinRoot().results;
    if (R[c]) { delete R[c][d]; if (!Object.keys(R[c]).length) delete R[c]; }
    return persist();
  },
  listResults: () => {
    const out = [];
    for (const [code, byDate] of Object.entries(naesinRoot().results)) {
      for (const [examDate, rec] of Object.entries(byDate || {})) if (rec) out.push({ ...rec, code, examDate });
    }
    return out;
  },
  getStudent: (c) => db.students[c] || null,
};

/* 하루브레인 저장소 어댑터 — db.haru 만 사용 (워커 haruStore 와 같은 계약). */
const haruRoot = () => {
  db.haru = db.haru || {};
  for (const k of ['packs', 'paperkeys', 'plans', 'states', 'mocks', 'paper', 'parents', 'dists', 'reports', 'aggs']) db.haru[k] = db.haru[k] || {};
  return db.haru;
};
const haruStore = {
  getPack: (id) => haruRoot().packs[id] || null, putPack: (id, rec) => { haruRoot().packs[id] = rec; persist(); }, deletePack: (id) => { delete haruRoot().packs[id]; persist(); },
  getPackIds: () => haruRoot().packIds || null, putPackIds: (ids) => { haruRoot().packIds = ids; persist(); },
  getPaperKey: (id) => haruRoot().paperkeys[id] || null, putPaperKey: (id, rec) => { haruRoot().paperkeys[id] = rec; persist(); },
  getPaperKeyIds: () => haruRoot().paperkeyIds || null, putPaperKeyIds: (ids) => { haruRoot().paperkeyIds = ids; persist(); },
  getPlan: (c) => haruRoot().plans[c] || null, putPlan: (c, rec) => { haruRoot().plans[c] = rec; persist(); }, deletePlan: (c) => { delete haruRoot().plans[c]; persist(); },
  getPlanIds: () => haruRoot().planIds || null, putPlanIds: (ids) => { haruRoot().planIds = ids; persist(); },
  getAtoms: () => haruRoot().atoms || null, putAtoms: (rec) => { haruRoot().atoms = rec; persist(); },
  getState: (c) => haruRoot().states[c] || null, putState: (c, rec) => { haruRoot().states[c] = rec; persist(); }, deleteState: (c) => { delete haruRoot().states[c]; persist(); },
  listStateCodes: () => Object.keys(haruRoot().states),
  getMock: (c) => haruRoot().mocks[c] || null, putMock: (c, rec) => { haruRoot().mocks[c] = rec; persist(); }, deleteMock: (c) => { delete haruRoot().mocks[c]; persist(); },
  getPaper: (c) => haruRoot().paper[c] || null, putPaper: (c, rec) => { haruRoot().paper[c] = rec; persist(); }, deletePaper: (c) => { delete haruRoot().paper[c]; persist(); },
  getParent: (t) => haruRoot().parents[t] || null, putParent: (t, rec) => { haruRoot().parents[t] = rec; persist(); }, deleteParent: (t) => { delete haruRoot().parents[t]; persist(); },
  getDist: (c, k) => haruRoot().dists[c + ':' + k] || null, putDist: (c, k, rec) => { haruRoot().dists[c + ':' + k] = rec; persist(); },
  getReports: (id) => haruRoot().reports[id] || null, putReports: (id, list) => { haruRoot().reports[id] = list; persist(); },
  getAgg: (w) => haruRoot().aggs[w] || null, putAgg: (w, rec) => { haruRoot().aggs[w] = rec; persist(); },
  getStudent: (c) => db.students[c] || null, putStudent: (c, rec) => { db.students[c] = rec; persist(); },
  listStudentCodes: () => Object.keys(db.students),
};
let HARU_ATOMS_CACHE = null;
/* 브레인레터 저장소 어댑터 — db.letter 만 사용 (워커 letterStore 와 같은 계약). 가족 링크는 db.parents(진로독서)를 읽는다 */
const letterRoot = () => { db.letter = db.letter || {}; for (const k of ['issues', 'states', 'images', 'push']) db.letter[k] = db.letter[k] || {}; return db.letter; };
/* 사진 바이트는 db.json 에 넣지 않는다(base64 로 부풀어 파일이 커진다) — DATA_DIR/letter-img/<id>.bin 파일로, 메타만 db.letter.images */
const LETTER_IMG_DIR = path.join(process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data'), 'letter-img');
const letterStore = {
  getIssue: (id) => letterRoot().issues[id] || null, putIssue: (id, rec) => { letterRoot().issues[id] = rec; persist(); }, deleteIssue: (id) => { delete letterRoot().issues[id]; persist(); },
  getIssueIds: () => letterRoot().issueIds || null, putIssueIds: (ids) => { letterRoot().issueIds = ids; persist(); },
  getState: (c) => letterRoot().states[c] || null, putState: (c, rec) => { letterRoot().states[c] = rec; persist(); }, deleteState: (c) => { delete letterRoot().states[c]; persist(); },
  listStateCodes: () => Object.keys(letterRoot().states),
  ...withPortalFamilies(portalFamilyStore),
  getAiUse: () => letterRoot().aiuse || null, putAiUse: (rec) => { letterRoot().aiuse = rec; persist(); },
  getImage: (id) => { const meta = letterRoot().images[id]; if (!meta) return null; try { return { bytes: fs.readFileSync(path.join(LETTER_IMG_DIR, id + '.bin')), meta }; } catch (e) { return null; } },
  putImage: (id, bytes, meta) => { fs.mkdirSync(LETTER_IMG_DIR, { recursive: true }); fs.writeFileSync(path.join(LETTER_IMG_DIR, id + '.bin'), Buffer.from(bytes)); letterRoot().images[id] = meta; persist(); },
  deleteImage: (id) => { delete letterRoot().images[id]; try { fs.unlinkSync(path.join(LETTER_IMG_DIR, id + '.bin')); } catch (e) { /* 이미 없음 */ } persist(); },
  listImages: () => Object.values(letterRoot().images),
  getPush: (k) => letterRoot().push[k] || null, putPush: (k, rec) => { letterRoot().push[k] = rec; persist(); }, delPush: (k) => { delete letterRoot().push[k]; persist(); },
  listPushKeys: () => Object.keys(letterRoot().push),
  getCalendar: () => letterRoot().calendar || null, putCalendar: (rec) => { letterRoot().calendar = rec; persist(); },
};
const haruAtomsFallback = async () => {
  if (!HARU_ATOMS_CACHE) { try { HARU_ATOMS_CACHE = JSON.parse(fs.readFileSync(path.join(HARU_DIR, 'atoms.json'), 'utf8')); } catch (e) { return null; } }
  return HARU_ATOMS_CACHE;
};
/* 탐구브레인 저장소 어댑터 — db.naesinTg만 사용.
   ponytail: 쪽 그림(base64)까지 db.json 한 파일에 둔다. 로컬 개발용으로는 충분하고, 문제지가 수백 건이 되면 쪽 그림만 파일로 뺀다. */
const naesinTgRoot = () => (db.naesinTg = db.naesinTg || { sheets: {}, sheetIds: null, pages: {}, states: {}, exams: {} });
const naesinTgStore = {
  getSheet: (id) => naesinTgRoot().sheets[id] || null,
  putSheet: (id, rec) => { naesinTgRoot().sheets[id] = rec; persist(); },
  delSheet: (id) => { delete naesinTgRoot().sheets[id]; persist(); },
  getSheetIds: () => naesinTgRoot().sheetIds,
  putSheetIds: (ids) => { naesinTgRoot().sheetIds = ids; persist(); },
  getPage: (id, n) => naesinTgRoot().pages[id + ':' + n] || null,
  putPage: (id, n, data) => { naesinTgRoot().pages[id + ':' + n] = data; persist(); },
  delPage: (id, n) => { if (naesinTgRoot().pages[id + ':' + n]) { delete naesinTgRoot().pages[id + ':' + n]; persist(); } },
  getState: (c) => naesinTgRoot().states[c] || null,
  putState: (c, rec) => { naesinTgRoot().states[c] = rec; persist(); },
  listStateCodes: () => Object.keys(naesinTgRoot().states),
  getExam: (s) => naesinTgRoot().exams[s] || null,
  putExam: (s, rec) => { naesinTgRoot().exams[s] = rec; persist(); },
  getTasks: () => naesinTgRoot().tasks || null,
  putTasks: (v) => { naesinTgRoot().tasks = v; persist(); },
  getStudent: (c) => db.students[c] || null,
  listStudentCodes: () => Object.keys(db.students),
};

/* 국어브레인 저장소 어댑터 — db.naesinKo만 사용.
   요약·서술형·오버레이를 state에서 분리해 둔다(국어 기획서 §8 저장 예산). */
const naesinKoRoot = () => {
  db.naesinKo = db.naesinKo || { packs: {}, packIds: [], states: {}, summaries: {}, reviews: {}, overlays: {}, exams: {}, tasks: {} };
  const r = db.naesinKo;
  r.summaries = r.summaries || {}; r.reviews = r.reviews || {}; r.overlays = r.overlays || {};
  return r;
};
let localKoPaperStore;
const koPaperDbPath=()=>path.join(process.env.DATA_DIR || path.join(ROOT,'data'),'naesin-ko-papers.sqlite');
async function openLocalKoPapers() {
  const filename=koPaperDbPath();
  const {DatabaseSync}=await import('node:sqlite');
  const storage=new DatabaseSync(filename);
  return createKoPaperStore((statement,...values)=>storage.prepare(statement).all(...values));
}
const koPapers=()=>localKoPaperStore??=openLocalKoPapers();

const naesinKoStore = {
  getPack: (id) => naesinKoRoot().packs[id] || null,
  putPack: (id, rec) => { naesinKoRoot().packs[id] = rec; persist(); },
  getPackIds: () => naesinKoRoot().packIds || null,
  putPackIds: (ids) => { naesinKoRoot().packIds = ids; persist(); },
  /* 검수 대기 목록 — 팩과 다른 자리다. 학생에게 갈 것과 안 갈 것을 저장 계층에서부터 가른다. */
  getPending: (id) => (naesinKoRoot().pendings || {})[id] || null,
  putPending: (id, rec) => { const r = naesinKoRoot(); r.pendings = r.pendings || {}; r.pendings[id] = rec; persist(); },
  getState: (c) => naesinKoRoot().states[c] || null,
  putState: (c, rec) => { naesinKoRoot().states[c] = rec; persist(); },
  listStateCodes: () => Object.keys(naesinKoRoot().states),
  getSummary: (c) => naesinKoRoot().summaries[c] || null,
  putSummary: (c, rec) => { naesinKoRoot().summaries[c] = rec; persist(); },
  listSummaryCodes: () => Object.keys(naesinKoRoot().summaries),
  getReviews: (c) => naesinKoRoot().reviews[c] || null,
  putReviews: (c, rec) => { naesinKoRoot().reviews[c] = rec; persist(); },
  getOverlay: (s) => naesinKoRoot().overlays[s] || null,
  putOverlay: (s, rec) => { naesinKoRoot().overlays[s] = rec; persist(); },
  getExam: (s) => naesinKoRoot().exams[s] || null,
  putExam: (s, rec) => { naesinKoRoot().exams[s] = rec; persist(); },
  getTask: (s) => naesinKoRoot().tasks[s] || null,
  putTask: (s, rec) => { naesinKoRoot().tasks[s] = rec; persist(); },
  getStudent: (c) => db.students?.[c] || null,
  listStudentCodes: () => Object.keys(db.students || {}),
};

/* 어휘브레인 저장소 어댑터 — db.hanja 만 사용(워드브레인과 같은 격리). 단어장 본문(books)과 목록(index)을 나눠 둔다.
   옛 db.json 에는 hanja 칸이 없으므로 첫 접근 때 만들어 준다. */
const hanjaRoot = () => {
  db.hanja = db.hanja || { books: {}, index: null, states: {}, assigns: {} };
  for (const k of ['books', 'states', 'summaries', 'assigns', 'tasks', 'push', 'remaps']) db.hanja[k] = db.hanja[k] || {};
  return db.hanja;
};
const hanjaStore = {
  getBook: (id) => hanjaRoot().books[id] || null,
  putBook: (id, rec) => { hanjaRoot().books[id] = rec; persist(); },
  deleteBook: (id) => { delete hanjaRoot().books[id]; persist(); },
  getBookIds: () => hanjaRoot().index || null,
  putBookIds: (list) => { hanjaRoot().index = list; persist(); },
  getState: (c) => hanjaRoot().states[c] || null,
  putState: (c, rec) => { hanjaRoot().states[c] = rec; persist(); },
  deleteState: (c) => { delete hanjaRoot().states[c]; persist(); },
  listStateCodes: () => Object.keys(hanjaRoot().states),
  getAssign: (c) => hanjaRoot().assigns[c] || null,
  putAssign: (c, rec) => { hanjaRoot().assigns[c] = rec; persist(); },
  deleteAssign: (c) => { delete hanjaRoot().assigns[c]; persist(); },
  listAssignCodes: () => Object.keys(hanjaRoot().assigns),
  getSummary: (c) => hanjaRoot().summaries[c] || null,
  putSummary: (c, rec) => { hanjaRoot().summaries[c] = rec; persist(); },
  deleteSummary: (c) => { delete hanjaRoot().summaries[c]; persist(); },
  listSummaryCodes: () => Object.keys(hanjaRoot().summaries),
  getTask: (s) => hanjaRoot().tasks[s] || null,
  putTask: (s, rec) => { hanjaRoot().tasks[s] = rec; persist(); },
  deleteTask: (s) => { delete hanjaRoot().tasks[s]; persist(); },
  listTaskScopes: () => Object.keys(hanjaRoot().tasks),
  getStrokes: () => hanjaRoot().strokes || null,
  putStrokes: (rec) => { hanjaRoot().strokes = rec; persist(); },
  getPush: (c) => hanjaRoot().push[c] || null,
  putPush: (c, rec) => { hanjaRoot().push[c] = rec; persist(); },
  delPush: (c) => { delete hanjaRoot().push[c]; persist(); },
  listPushCodes: () => Object.keys(hanjaRoot().push),
  getRemap: (id) => hanjaRoot().remaps[id] || null,
  putRemap: (id, rec) => { hanjaRoot().remaps[id] = rec; persist(); },
  deleteRemap: (id) => { delete hanjaRoot().remaps[id]; persist(); },
  getStudent: (c) => db.students[c] || null,
  listStudentCodes: () => Object.keys(db.students),
};
/* 청크브레인 저장소 어댑터 — db.chunk 만 사용(학생 기록·관리용 요약). 콘텐츠는 저장소에 없다. */
const chunkRoot = () => { db.chunk = db.chunk || { states: {}, summaries: {}, assigns: {} }; db.chunk.assigns = db.chunk.assigns || {}; db.chunk.pushes = db.chunk.pushes || {}; return db.chunk; };
const chunkStore = {
  getState: (c) => chunkRoot().states[c] || null,
  putState: (c, rec) => { chunkRoot().states[c] = rec; persist(); },
  deleteState: (c) => { delete chunkRoot().states[c]; persist(); },
  getSummary: (c) => chunkRoot().summaries[c] || null,
  putSummary: (c, rec) => { chunkRoot().summaries[c] = rec; persist(); },
  deleteSummary: (c) => { delete chunkRoot().summaries[c]; persist(); },
  listSummaryCodes: () => Object.keys(chunkRoot().summaries),
  getAssign: (c) => chunkRoot().assigns[c] || null,
  putAssign: (c, rec) => { chunkRoot().assigns[c] = rec; persist(); },
  deleteAssign: (c) => { delete chunkRoot().assigns[c]; persist(); },
  listAssignCodes: () => Object.keys(chunkRoot().assigns),
  /* 선생님 지문 — 워커의 chunk:customs 키와 같은 모양({items, updatedAt}) */
  getCustoms: () => chunkRoot().customs || null,
  putCustoms: (rec) => { chunkRoot().customs = rec; persist(); },
  ...withPortalFamilies(portalFamilyStore),
  /* 가족 알림 구독 — 워커의 chunk:push:<key> 와 같은 모양 */
  getPush: (k) => (chunkRoot().pushes || {})[k] || null,
  putPush: (k, rec) => { chunkRoot().pushes = chunkRoot().pushes || {}; chunkRoot().pushes[k] = rec; persist(); },
  delPush: (k) => { if (chunkRoot().pushes) delete chunkRoot().pushes[k]; persist(); },
  listPushKeys: () => Object.keys(chunkRoot().pushes || {}),
};

const VOCAB_PUSH_ENV = {
  publicKey: process.env.VAPID_PUBLIC_KEY || '',
  privateJwk: process.env.VAPID_PRIVATE_JWK || '',
  subject: process.env.VAPID_SUBJECT || 'mailto:admin@wb.local',
};

/* ── 유틸 ── */
const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  /* nosniff — 워커와 같은 헤더. API JSON 을 브라우저가 HTML 로 추측 렌더하는 길을 막는다. */
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
};
/* 요청 몸통 상한 — 라우트별. 팩 업로드(4.5MB)·교재 원문(워커 계약 5MB)만 크고 나머지는 2MB 그대로.
   초과하면 413 JSON 으로 답한다: 전에는 소켓을 끊어(destroy) 클라이언트가 빈 응답·연결 오류만 봤다.
   남은 몸통은 resume() 으로 흘려보내야 응답이 정상으로 나간다 — 안 읽고 응답하면 큰 몸통은 RST 로 끝난다. */
const BODY_LIMIT_DEFAULT = 2_000_000;
const BODY_LIMIT_TEXTBOOK = 5_500_000;
/* 가져오기는 export 스냅샷 전체를 받는다 — 교재 원문·학생 기록이 다 들어와 기본 2MB 로는 못 받는다 */
const BODY_LIMIT_IMPORT = 24_000_000;
const bodyLimit = (p) => (p.startsWith('/api/naesin-tg/') ? naesinTgBodyLimit(p) : p.startsWith('/api/naesin-ko/') ? naesinKoBodyLimit(p) : p.startsWith('/api/naesin/') ? naesinBodyLimit(p) : p.startsWith('/api/haru/') ? haruBodyLimit(p) : p.startsWith('/api/hanja/') ? hanjaBodyLimit(p) : p.startsWith('/api/letter/') ? letterBodyLimit(p) : p === '/api/admin/textbook-src' ? BODY_LIMIT_TEXTBOOK : p === '/api/admin/import' ? BODY_LIMIT_IMPORT : BODY_LIMIT_DEFAULT);
const tooLarge = () => { const e = new Error('too large'); e.status = 413; return e; };
const readBody = (req, limit = BODY_LIMIT_DEFAULT) => new Promise((resolve, reject) => {
  /* 조각을 Buffer 로 모아 한 번에 디코딩한다 — 조각마다 문자열로 바꾸면 조각 경계에 걸린 한글(3바이트)이 깨진다.
     큰 팩(한글 본문 수 MB)이 그 경계를 수십 번 지난다. 상한도 바이트로 잰다. */
  const chunks = []; let n = 0; let over = false;
  req.on('data', (c) => {
    if (over) return;
    n += c.length;
    if (n > limit) { over = true; chunks.length = 0; req.resume(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    if (over) { reject(tooLarge()); return; }
    // 삭제 전에 연결된 느린 요청도, 몸통을 다 받은 뒤에는 폐기된 토큰으로 저장하지 못한다.
    if (req.wbStudentCode && auth(req)?.code !== req.wbStudentCode) {
      reject(Object.assign(new Error('학생 연동이 해제됐습니다. 다시 연결해 주세요.'), { code: 'AUTH_REVOKED' })); return;
    }
    const buf = Buffer.concat(chunks).toString('utf8');
    try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); }
  });
  req.on('error', reject);
});
const PEND_TTL = 30 * 60 * 1000;   /* 연동 요청 30분 */
const newToken = async (code, admin, adminEpoch) => {
  const t = crypto.randomUUID().replace(/-/g, '');
  db.tokens[t] = { code, admin: !!admin, exp: Date.now() + TOKEN_TTL, ...(admin && localAdmin ? { adminEpoch } : {}) };
  await persistAuth();
  return t;
};
const auth = (req) => {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  const rec = t && db.tokens[t];
  if (!rec || rec.exp < Date.now() || (rec.admin && localAdmin && !localAdmin.accepts(rec))) return null;
  return rec;
};
const nowIso = () => new Date().toISOString();

/* ── 학생 요약 계산 (관리 현황판용) ── */
function dkeyOffset(off) {
  const d = new Date(); d.setDate(d.getDate() + off);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function summarize(code) {
  const st = db.states[code];
  const stu = db.students[code] || {};
  const base = { code, name: stu.name || '', cls: stu.cls || '', grade: stu.grade || '', level: stu.level || '', linked: !!st };
  if (!st || !st.state) return { ...base, today: false, streak: 0, week: 0, reads: 0, acc: null, vocab: 0, scraps: 0, reports: 0, redbook: 0, train: 0, appLevel: '', lastActive: st ? st.updatedAt : null };
  const S = st.state;
  const days = S.days || {};
  let streak = 0; let k = dkeyOffset(0);
  if (!days[k]) k = dkeyOffset(-1);
  for (let i = 0; i < 999 && days[k]; i++) { streak++; const d = new Date(k + 'T12:00:00'); d.setDate(d.getDate() - 1); k = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  let week = 0; for (let i = 0; i < 7; i++) if (days[dkeyOffset(-i)]) week++;
  const quiz = Object.values(S.quiz || {});
  const qt = quiz.reduce((s, q) => s + (q.total || 0), 0);
  const qc = quiz.reduce((s, q) => s + (q.correct || 0), 0);
  return {
    ...base,
    today: !!days[dkeyOffset(0)],
    streak, week,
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

/* ── 학부모 리포트 ── */
let TITLE_CACHE = { t: 0, map: null };
function titleMap() {
  if (TITLE_CACHE.map && Date.now() - TITLE_CACHE.t < 60_000) return TITLE_CACHE.map;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'articles.json'), 'utf8'));
    const m = {};
    for (const a of d.articles || []) {
      m[a.id] = {};
      for (const lv of ['L1', 'L2', 'L3', 'L4']) if (a.levels && a.levels[lv]) m[a.id][lv] = a.levels[lv].title;
    }
    TITLE_CACHE = { t: Date.now(), map: m };
  } catch (e) { TITLE_CACHE = { t: Date.now(), map: TITLE_CACHE.map || {} }; }
  return TITLE_CACHE.map;
}
/* 교재(어휘가 독해다) — 정적 파일 하나, 제목 맵과 같은 방식으로 캐시 */
let TB_CACHE = { t: 0, data: null };
function textbookRaw() {
  if (TB_CACHE.data && Date.now() - TB_CACHE.t < 60_000) return TB_CACHE.data;
  /* 원문은 관리 웹 업로드분(db.textbookSrc)이 정본 — 공개 저장소에서 파일을 뺐다(2026-09).
     로컬 파일(reading/textbook.json)은 개발 편의용 폴백이며 gitignore 대상이다. */
  let data = (db.textbookSrc && db.textbookSrc.src) || null;
  if (!data) {
    try { data = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'textbook.json'), 'utf8')); } catch (e) {}
  }
  TB_CACHE = { t: Date.now(), data: data || TB_CACHE.data || { books: [] } };
  return TB_CACHE.data;
}
/* 강사 검수 결과를 덧씌운 교재 — 화면에 나가는 것은 언제나 이쪽이다 */
function textbook() { return withOverlay(textbookRaw(), db.textbook || {}); }

function parentSummary(stu, st, vst, assignRec) {
  const titles = titleMap();
  const sum = summarize(stu.code);
  const S = (st && st.state) || {};
  const days = S.days || {};
  const dows = ['일', '월', '화', '수', '목', '금', '토'];
  const weekDays = [];
  for (let i = 6; i >= 0; i--) {
    const k = dkeyOffset(-i);
    const d = new Date(k + 'T12:00:00');
    weekDays.push({ dow: dows[d.getDay()], done: !!days[k], today: i === 0 });
  }
  /* 제목을 못 찾아도 내부 id를 학부모에게 보이지 않는다 — 지문 이름이 바뀌거나 내려가면 생긴다 */
  const anyTitle = (id, lv) => (titles[id] && (titles[id][lv] || titles[id].L3 || titles[id].L2 || titles[id].L1 || titles[id].L4)) || '읽은 글';
  const recent = Object.entries(S.readings || {})
    .sort((x, y) => (y[1].date < x[1].date ? -1 : 1))
    .slice(0, 5)
    .map(([id, r]) => ({ date: r.date, title: anyTitle(id, r.level) }));
  const reports = (S.reports || []).slice(-3).reverse().map(r => ({ title: r.title || '탐구보고서', done: r.done || '' }));
  const sp = S.speed || [];
  const speed = sp.length >= 2 ? { last: sp[sp.length - 1].cpm, delta: sp[sp.length - 1].cpm - sp[0].cpm } : null;
  return {
    name: stu.name, cls: stu.cls || '', grade: stu.grade || '', level: sum.level || sum.appLevel || '',
    today: sum.today, streak: sum.streak, week: sum.week, weekDays,
    reads: sum.reads, acc: sum.acc, vocab: sum.vocab, redbook: sum.redbook, train: sum.train,
    recent, reports, speed, lastActive: sum.lastActive, generatedAt: nowIso(),
    wordbrain: vocabSummary(vst),
    book: coachingCard(textbook(), stu.book, vst, assignRec),
  };
}

/* ── 정적 파일 ── */
const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.pdf': 'application/pdf', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
function serveFile(res, base, rel) {
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  let fp = path.join(base, safe);
  if (!fp.startsWith(base)) { res.writeHead(403); res.end(); return; }
  if (fs.existsSync(fp) && fs.statSync(fp).isDirectory()) fp = path.join(fp, 'index.html');
  /* 배포본(Cloudflare)은 /admin/vocab-review 처럼 확장자 없이 열린다.
     로컬만 404가 나면 주소를 헛짚게 되므로 여기서도 .html을 한 번 더 찾아본다. */
  if (!fs.existsSync(fp) && !path.extname(fp) && fs.existsSync(fp + '.html')) fp += '.html';
  if (!fs.existsSync(fp)) { res.writeHead(404); res.end('not found'); return; }
  /* 학년대별 지문 데이터는 ?v=<버전> 을 달고 오므로 오래 캐시해도 안전하다
     (배포본은 reading/_headers 가 같은 규칙을 준다) */
  const cachePath = fp.replace(/\\/g, '/'); // Windows 로컬 서버에서도 같은 캐시 정책을 적용한다.
  const cacheable = /(^|\/)(articles-L[1-4]|hanja)\.json$/.test(cachePath) || /\/letter\/fonts\/.+\.woff2$/.test(cachePath);   // 글꼴 조각은 경로에 판이 박혀 있다(워커와 같은 규칙)
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream',
    'Cache-Control': cacheable ? 'public, max-age=604800' : 'no-store',
  });
  fs.createReadStream(fp).pipe(res);
}

/* ── 서버 ── */
const server = http.createServer(async (req, res) => {
  /* 운영(Cloudflare)이 reading/_headers 로 전 경로에 붙이는 보안 헤더를 이 서버도 붙인다.
     노출 경로가 늘어나도(터널·포트포워딩) 라우팅 어디서도 빠지지 않게 핸들러 맨 앞 한 곳에서 건다. */
  applySecurityHeaders(res);
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    /* API */
    if (p.startsWith('/api/')) {
      if (INHOUSE_ONLY) {
        if (p === '/api/naesin/admin/job/extract') {
          req.resume();
          return json(res, 403, { error: '원내 자료 보관 모드에서는 구매 원천을 외부 AI로 보내지 않습니다. 로컬 추출 JSON을 반입하세요.' });
        }
        const studentPath = p === '/api/login' || p === '/api/login/status'
          || (p.startsWith('/api/naesin/') && !p.startsWith('/api/naesin/admin/'));
        const materialPath = p === '/api/naesin/admin/pack' || p.startsWith('/api/naesin/admin/job')
          || p.startsWith('/api/naesin/admin/live') || p === '/api/admin/export' || p === '/api/admin/import'
          || p === '/api/admin/textbook-src' || p === '/api/naesin/admin/audio';
        if ((studentPath || materialPath) && !inhouseAccess(req)) {
          req.resume();
          return json(res, 403, { error: '학생 학습과 구매 자료 반입·열람은 허용된 학원 네트워크에서만 가능합니다.' });
        }
      }
      /* ai: AI 연상을 쓸 수 있는지. 키가 없으면 앱이 「AI 연상 만들기」 버튼을 감춘다 —
         눌러도 안 되는 버튼은 학생에게 앱이 고장 난 것처럼 보인다.
         키를 넣으면 다음 접속부터 버튼이 저절로 돌아온다. 값이 아니라 있고 없음만 알린다. */
      if (p === '/api/health') return json(res, 200, { ok: true, service: 'wb-reading', runtime: 'node', localPdfReview: INHOUSE_ONLY && inhouseAccess(req), time: nowIso(), ai: !!process.env.ANTHROPIC_API_KEY });

      /* PC는 영어 학생 기록의 정본이다. 가족·서비스 키는 별도 계약이며 학생 Bearer로 겸용하지 않는다. */
      const who = auth(req);
      if (INHOUSE_ONLY && who && !who.admin && appOfPath(p) !== 'naesin' && !INHOUSE_SHARED_APIS.has(p)) {
        req.resume();
        return json(res, 403, { error: '이 PC의 학생 접속은 영어 내신브레인 전용이에요. 다른 앱은 학원에서 안내한 주소를 쓰세요.' });
      }

      /* 기존 가족 링크·서비스 키도 로컬 학생 기록을 만들 수 있다. 인증 전 경로까지 함께 닫는다.
         발행 상태 지도·128비트 사진 주소는 관리 화면의 정적 보조자료라 그대로 둔다. */
      if (ADMIN_ONLY && (p === '/api/login' || p === '/api/login/status' || p.startsWith('/api/parent/')
          || p === '/api/haru/parent' || p === '/api/chunk/parent' || p.startsWith('/api/chunk/parent/')
          || p === '/api/letter/parent' || p.startsWith('/api/letter/parent/') || p === '/api/portal/family-link')) {
        req.resume();
        return json(res, 403, { error: '이 주소는 관리 전용이에요. 학생·가족 앱은 학원에서 안내한 주소를 쓰세요.' });
      }

      if (p === '/api/portal/family-link') {
        const out = await handlePortalFamilyLink({ method: req.method,
          authorization: req.headers.authorization, secret: process.env.WB_PARENT_PORTAL_LINK_SECRET,
          getBody: () => readBody(req, PORTAL_LINK_BODY_LIMIT), store: { ...portalFamilyStore,
            /* 기존 가족 재시도도 메모리 기록만으로 성공하지 않게 디스크 저장을 확인한다. */
            getFamily: async (t) => { const record = portalFamilyStore.getFamily(t); if (record) await persist(); return record; },
          } });
        req.resume();
        return json(res, out.status, out.body);
      }

      if (p === '/api/pub' && req.method === 'GET') return json(res, 200, { map: db.pubmap || {} });

      if (p === '/api/parent/summary' && req.method === 'GET') {
        const t = url.searchParams.get('t') || '';
        const code = /^[A-Za-z0-9]{16,64}$/.test(t) ? (db.parents || {})[t] : null;
        const stu = code && db.students[code];
        if (!stu) return json(res, 404, { error: '유효하지 않은 링크예요. 학원에 문의해 주세요.' });
        return json(res, 200, parentSummary(stu, db.states[code] || null, vocabStore.getState(code), vocabStore.getAssign(code)));
      }

      /* 학생 연동은 '요청 → 강사 승인' 두 단계 (워커와 동일) */
      if (p === '/api/login' && req.method === 'POST') {
        const { code, device } = await readBody(req);
        const stu = code && db.students[String(code).trim()];
        if (!stu) return json(res, 401, { error: '등록되지 않은 학생 코드예요. 선생님께 확인해 주세요.' });
        const nonce = crypto.randomUUID().replace(/-/g, '');
        db.pending = db.pending || {};
        db.pending[nonce] = {
          code: stu.code, name: stu.name, cls: stu.cls || '', grade: stu.grade || '',
          device: String(device || '').slice(0, 40), at: new Date().toISOString(),
          state: 'waiting', exp: Date.now() + PEND_TTL,
        };
        await persistAuth();
        return json(res, 200, { pending: true, nonce, name: stu.name });
      }

      if (p === '/api/login/status' && req.method === 'GET') {
        const nonce = url.searchParams.get('n') || '';
        const rec = db.pending && db.pending[nonce];
        if (!rec || rec.exp < Date.now()) { if (rec) { delete db.pending[nonce]; await persistAuth(); } return json(res, 404, { error: '연동 요청이 만료됐어요. 코드를 다시 입력해 주세요.' }); }
        if (rec.state === 'denied') { delete db.pending[nonce]; await persistAuth(); return json(res, 200, { denied: true }); }
        if (rec.state !== 'approved') return json(res, 200, { pending: true, name: rec.name });
        const stu = db.students[rec.code];
        if (!stu) return json(res, 404, { error: '학생 정보를 찾을 수 없어요.' });
        delete db.pending[nonce];
        return json(res, 200, { token: await newToken(stu.code, false), student: stu });
      }

      /* 임시 로그인은 이 경로만 사용할 수 있고 일반 관리자 세션이 아니다. */
      if (p === '/api/admin/password' && req.method === 'POST') {
        if (!localAdmin) { req.resume(); return json(res, 404, { error: '지원하지 않는 경로입니다.' }); }
        const token = (req.headers.authorization || '').replace(/^Bearer /, '');
        const changed = localAdmin.change(token, await readBody(req, 4096));
        if (!changed.ok) return json(res, changed.status, { error: changed.error });
        return json(res, 200, { token: await newToken('__admin__', true, changed.epoch), via: 'account' });
      }

      /* 관리 로그인 — 아이디·비밀번호 또는 PIN (워커와 같은 판정기) */
      if (p === '/api/admin/login' && req.method === 'POST') {
        const body = await readBody(req, 4096);
        const login = localAdmin ? localAdmin.login(body, req.socket.remoteAddress || '') : await checkAdminLogin(body, { ADMIN_PIN, ADMIN_ID, ADMIN_PASSWORD });
        if (!login.ok) return json(res, login.status || 401, { error: login.error });
        if (login.passwordChangeRequired) return json(res, 200, { passwordChangeRequired: true, changeToken: login.changeToken });
        return json(res, 200, { token: await newToken('__admin__', true, login.epoch), via: login.via });
      }

      /* 하루브레인 부모 화면 — ptoken 으로만, 로그인 없음 (워커와 동일) */
      if (p === '/api/haru/parent' && req.method === 'GET') {
        const out = await handleHaru({ path: p, method: 'GET', who: null, query: url.searchParams, getBody: () => readBody(req), store: haruStore });
        return json(res, out.status, out.body);
      }
      /* 브레인레터 무인증 경로 — 가족 링크·가족 알림 구독·사진(id 가 곧 열쇠) (워커와 동일) */
      /* 청크브레인 가족 링크 — ptoken 으로만, 로그인 없음 (워커와 동일) */
      if (p === '/api/chunk/parent' || p.startsWith('/api/chunk/parent/')) {
        if (Number(req.headers['content-length'] || 0) > 300_000) { req.resume(); return json(res, 413, { error: '요청이 너무 커서 받을 수 없어요.' }); }
        const out = await handleChunk({ path: p, method: req.method, who: null, query: url.searchParams, getBody: () => readBody(req), store: chunkStore, push: VOCAB_PUSH_ENV });
        return json(res, out.status, out.body);
      }
      if (p === '/api/letter/parent' || p.startsWith('/api/letter/parent/') || p.startsWith('/api/letter/img/')) {
        const out = await handleLetter({ path: p, method: req.method, who: null, query: url.searchParams, getBody: () => readBody(req), store: letterStore, push: VOCAB_PUSH_ENV });
        if (out.bytes) { res.writeHead(out.status, out.headers); res.end(Buffer.from(out.bytes)); return; }
        return json(res, out.status, out.body);
      }

      if (!who) return json(res, 401, { error: '로그인이 필요합니다.' });
      if (ADMIN_ONLY && !who.admin) {
        req.resume();
        return json(res, 403, { error: '이 주소는 관리 전용이에요. 학생 앱은 학원에서 안내한 주소를 쓰세요.' });
      }
      if (!who.admin) req.wbStudentCode = who.code;

      /* apps 게이트(기획서 D-6) — who 검증 직후 한 곳 (워커와 동일). apps null 은 재원생(전부), 배열은 그 목록만 */
      if (!who.admin && !allowedApp(db.students[who.code] || null,
        INHOUSE_ONLY && INHOUSE_SHARED_APIS.has(p) ? null : isKoPaperPath(p)?'naesin-ko':appOfPath(p))) return json(res, 403, { error: '이 앱의 이용 대상이 아니에요.' });
      /* 토큰 재발급 — 구 토큰은 만료 시각까지 유효 (워커와 동일) */
      if (p === '/api/token/refresh' && req.method === 'POST') return json(res, 200, { token: await newToken(who.code, who.admin, who.adminEpoch), exp: new Date(Date.now() + TOKEN_TTL).toISOString() });

      /* 하루브레인 (/api/haru/*) — 인증만 공유, 저장·라우트는 격리 (워커와 동일) */
      if (p.startsWith('/api/haru/')) {
        if (Number(req.headers['content-length'] || 0) > haruBodyLimit(p)) { req.resume(); return json(res, 413, { error: '요청이 너무 커서 받을 수 없어요.' }); }
        const out = await handleHaru({ path: p, method: req.method, who, query: url.searchParams, getBody: () => readBody(req, haruBodyLimit(p)), store: haruStore,
          atomsFallback: haruAtomsFallback, randomToken: () => crypto.randomUUID().replace(/-/g, '') });
        return json(res, out.status, out.body);
      }

      /* 어휘브레인 (/api/hanja/*) — 인증만 공유, 저장·라우트는 격리(워커와 동일). 단어장은 db.hanja 에만 산다 */
      if (p.startsWith('/api/hanja/')) {
        if (Number(req.headers['content-length'] || 0) > hanjaBodyLimit(p)) { req.resume(); return json(res, 413, { error: '요청이 너무 커서 받을 수 없어요.' }); }
        const out = await handleHanja({ path: p, method: req.method, who, query: url.searchParams, getBody: () => readBody(req, hanjaBodyLimit(p)), store: hanjaStore, push: VOCAB_PUSH_ENV });
        return json(res, out.status, out.body);
      }

      /* 브레인레터 (/api/letter/*) — 인증만 공유, 저장·라우트는 격리 (워커와 동일) */
      if (p.startsWith('/api/letter/')) {
        if (Number(req.headers['content-length'] || 0) > letterBodyLimit(p)) { req.resume(); return json(res, 413, { error: '요청이 너무 커서 받을 수 없어요.' }); }
        const out = await handleLetter({ path: p, method: req.method, who, query: url.searchParams, getBody: () => readBody(req, letterBodyLimit(p)), store: letterStore,
          origin: 'http://' + (req.headers.host || ('localhost:' + PORT)), push: VOCAB_PUSH_ENV,
          ai: { apiKey: process.env.ANTHROPIC_API_KEY || '', model: process.env.LETTER_AI_MODEL || '', env: process.env, imageKey: process.env.GEMINI_API_KEY || '', imageModel: process.env.LETTER_IMAGE_MODEL || '' },
          randomToken: () => crypto.randomUUID().replace(/-/g, '') });
        return json(res, out.status, out.body);
      }

      /* 워드브레인 (/api/vocab/*) — 인증만 공유, 저장·라우트는 격리 */
      if (p.startsWith('/api/vocab/')) {
        const out = await handleVocab({
          path: p, method: req.method, who,
          getBody: () => readBody(req), store: vocabStore,
          ai: { apiKey: process.env.ANTHROPIC_API_KEY || '', model: process.env.VOCAB_AI_MODEL || '', env: process.env },
          push: VOCAB_PUSH_ENV,
        });
        return json(res, out.status, out.body);
      }

      /* 청크브레인 (/api/chunk/*) — 인증만 공유, 저장소는 db.chunk (워커와 동일) */
      if (p.startsWith('/api/chunk/')) {
        if (Number(req.headers['content-length'] || 0) > 300_000) { req.resume(); return json(res, 413, { error: '요청이 너무 커서 받을 수 없어요.' }); }
        const out = await handleChunk({ path: p, method: req.method, who, getBody: () => readBody(req), store: chunkStore });
        return json(res, out.status, out.body);
      }

      /* 탐구브레인 (/api/naesin-tg/*) — 사회·과학 내신. 저장소만 db.naesinTg. */
      if (p.startsWith('/api/naesin-tg/')) {
        if (Number(req.headers['content-length'] || 0) > naesinTgBodyLimit(p)) { req.resume(); return json(res, 413, { error: '요청이 너무 커서 받을 수 없어요.' }); }
        const out = await handleNaesinTg({
          path: p, method: req.method, who, query: url.searchParams,
          getBody: () => readBody(req, naesinTgBodyLimit(p)), store: naesinTgStore,
        });
        return json(res, out.status, out.body);
      }

      /* 국어브레인 (/api/naesin-ko/*) — 영어와 같은 격리 원칙, 저장소만 db.naesinKo.
         /api/naesin/ 보다 먼저 본다 — 접두어가 겹치지는 않지만 순서를 명시해 둔다. */
      if (p.startsWith('/api/naesin-ko/')) {
        /* 상한은 워커와 같은 함수에서 온다 — 로컬에서만 통과하거나 로컬에서만 막히는 팩이 생기면
           안 된다(기본 2MB 로는 3MB 짜리 단원 팩이 로컬에서만 413 이었다). */
        if (Number(req.headers['content-length'] || 0) > naesinKoBodyLimit(p)) { req.resume(); return json(res, 413, { error: '요청이 너무 커서 받을 수 없어요.' }); }
        const ctx = {path:p,method:req.method,who,query:url.searchParams,
          getBody:()=>readBody(req,naesinKoBodyLimit(p)),store:naesinKoStore};
        const out = isKoPaperPath(p)
          ? await handleKoPapers({...ctx,papers:async (...args)=>(await koPapers())(...args)})
          : await handleNaesinKo(ctx);
        return json(res, out.status, out.body);
      }

      /* 내신 (/api/naesin/*) — 인증만 공유, 저장·라우트는 격리 (vocab 선례).
         json()이 모든 응답에 no-store를 붙인다 — 기획서 §10-3. */
      if (p.startsWith('/api/naesin/')) {
        if (p === '/api/naesin/admin/audio') {
          if (!INHOUSE_ONLY || !inhouseAccess(req) || !who.admin) return json(res,403,{error:'원내 PC 관리자만 음성 준비 현황을 볼 수 있습니다.'});
          if (req.method !== 'GET') { req.resume(); return json(res,405,{error:'GET 요청만 가능합니다.'}); }
          return json(res,200,{audio:preparedAudio.status()});
        }
        if (p === '/api/naesin/tts') {
          if (!INHOUSE_ONLY || !inhouseAccess(req)) { req.resume(); return json(res,403,{error:'영어 음성은 원내에서만 사용할 수 있습니다.'}); }
          if (req.method !== 'POST') { req.resume(); return json(res,405,{error:'POST 요청만 가능합니다.'}); }
          const body = await readBody(req, 8000);
          const input = speechInput(body);
          if (!input || typeof body.packId !== 'string') return json(res,400,{error:'영어 문장 또는 읽기 속도를 확인해 주세요.'});
          const allowed = await handleNaesin({path:'/api/naesin/pack',method:'GET',who,query:new URLSearchParams({id:body.packId}),store:naesinStore});
          if (allowed.status !== 200) return json(res,allowed.status,allowed.body);
          try {
            const audio = await preparedAudio.read(allowed.body.pack, input.text);
            if (audio.forbidden) return json(res,403,{error:'이 교재의 듣기 본문이 아닙니다.'});
            if (audio.missing) return json(res,425,{error:'이 단원의 음성을 PC에서 미리 준비하고 있습니다. 준비 완료 후 다시 눌러 주세요.',code:'AUDIO_PREPARING'});
            const bytes = audio.bytes;
            res.writeHead(200,{'Content-Type':'audio/wav','Cache-Control':'no-store','Content-Length':bytes.length,'X-Content-Type-Options':'nosniff'});
            return res.end(bytes);
          } catch { return json(res,503,{error:'영어 음성을 준비하지 못했습니다. 잠시 후 다시 듣기를 눌러 주세요.'}); }
        }
        if (p === '/api/naesin/item-image') {
          if (!INHOUSE_ONLY || !inhouseAccess(req)) return json(res,403,{error:'원내에서만 원문을 볼 수 있습니다.'});
          if (req.method !== 'GET') { req.resume(); return json(res,405,{error:'GET 요청만 가능합니다.'}); }
          const allowed = await handleNaesin({path:'/api/naesin/pack',method:'GET',who,query:url.searchParams,store:naesinStore});
          if (allowed.status !== 200) return json(res,allowed.status,allowed.body);
          const item = (allowed.body.pack.items || []).find(it => it.id === url.searchParams.get('item'));
          const index = url.searchParams.get('index') || '0';
          if (!/^[0-2]$/.test(index) || !item || item.source === '00' || !item.sourceImages?.[Number(index)]) return json(res,404,{error:'문제 원문이 없습니다.'});
          try {
            const bytes = readQuestionImage(process.env.DATA_DIR || path.join(ROOT,'data'),item.sourceImages[Number(index)]);
            res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
            return res.end(bytes);
          } catch { return json(res,404,{error:'문제 원문을 불러오지 못했습니다.'}); }
        }
        if (p === '/api/naesin/admin/source-library') {
          if (!INHOUSE_ONLY || !inhouseAccess(req) || !who.admin) return json(res, 403, { error: '원내 PC 관리자만 원본 자료를 열 수 있습니다.' });
          if (req.method !== 'GET') { req.resume(); return json(res, 405, { error: 'GET 요청만 가능합니다.' }); }
          try {
            const material = readSourceLibrary(process.env.DATA_DIR || path.join(ROOT, 'data'), url.searchParams.has('id') ? url.searchParams.get('id') : undefined, url.searchParams.get('sha256'));
            if (!material.bytes) return json(res, 200, material);
            res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'Content-Disposition': 'inline; filename="source.pdf"' });
            return res.end(material.bytes);
          } catch (error) {
            return json(res, error.message === 'LOCAL_SOURCE_CHANGED' ? 409 : 404, { error: '원본 보관 상태를 확인하고 목록을 다시 여세요.' });
          }
        }
        /* 파일 선택 없이 기존 원내 보관본을 연결한다. 워커·외부 관리·학생에게는 원본을 내주지 않는다. */
        if (p === '/api/naesin/admin/job/local-review' || p === '/api/naesin/admin/job/local-pdf') {
          if (!INHOUSE_ONLY || !inhouseAccess(req) || !who.admin) return json(res, 403, { error: '원내 PC 관리자만 원본 자료를 열 수 있습니다.' });
          if (req.method !== 'GET') { req.resume(); return json(res, 405, { error: 'GET 요청만 가능합니다.' }); }
          const id = url.searchParams.get('id') || '', source = url.searchParams.get('source'), expectedSha256 = url.searchParams.get('sha256');
          if (!/^job-[a-z0-9]{6,20}$/.test(id) || (p.endsWith('/local-pdf') && (!/^(?:00|01|02|03|04s|04t|05s|05t|06s|06t|07|08|09)$/.test(source) || !/^[a-f0-9]{64}$/.test(expectedSha256)))) return json(res, 400, { error: '작업 또는 자료 번호·원본 확인값이 올바르지 않습니다.' });
          const job = naesinStore.getJob(id);
          if (!job) return json(res, 404, { error: '검수 작업을 찾을 수 없습니다.' });
          if (PACKCHECK.rightsErrors((job.meta || {}).rights).length) { req.resume(); return json(res, 403, { error: '권리 확인이 없어 자료를 열 수 없습니다.' }); }
          try {
            const material = readLocalMaterials(process.env.DATA_DIR || path.join(ROOT, 'data'), job.packId, p.endsWith('/local-pdf') ? source : undefined, expectedSha256);
            if (!material.bytes) return json(res, 200, material);
            res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'Content-Disposition': 'inline; filename="source-' + source + '.pdf"' });
            return res.end(material.bytes);
          } catch (error) {
            if (error.message === 'LOCAL_SOURCE_CHANGED') return json(res, 409, { error: '원본 자료가 바뀌었습니다. PC 자료를 다시 연결해 확인하세요.' });
            return json(res, 404, { error: '원내 보관 원본과 검수 초안을 확인할 수 없습니다. 자료 반입 상태를 확인하세요.' });
          }
        }
        /* content-length 가 오면 읽기 전에 거른다(워커와 동일) — 없으면(chunked) readBody 의 스트림 상한이 잡는다 */
        if (Number(req.headers['content-length'] || 0) > naesinBodyLimit(p)) { req.resume(); return json(res, 413, { error: '요청이 너무 커서 받을 수 없어요.' }); }
        const ctx = {
          path: p, method: req.method, who, query: url.searchParams,
          getBody: () => readBody(req, naesinBodyLimit(p)), store: naesinStore,
        };
        /* 팩 제작 스튜디오가 먼저 본다 — 자기 경로가 아니면 null 을 돌려 다음 라우터로 넘긴다 */
        const st = await handleStudio({
          ...ctx,
          localPdfReview: INHOUSE_ONLY && inhouseAccess(req),
          ai: { apiKey: INHOUSE_ONLY ? '' : process.env.ANTHROPIC_API_KEY || '', model: process.env.NAESIN_AI_MODEL || '', env: process.env },
        });
        if (st) return json(res, st.status, st.body);
        const out = await handleNaesin(ctx);
        if (p === '/api/naesin/pack' && out.status === 200) preparedAudio.prioritize(out.body.pack.packId);
        if (p === '/api/naesin/exam' && out.status === 200 && kokoro.enabled) out.body.localTts = true;
        return json(res, out.status, out.body);
      }

      /* 학생 API */
      if (p === '/api/pull' && req.method === 'GET' && !who.admin) {
        const st = db.states[who.code] || null;
        const stu = db.students[who.code] || null;
        return json(res, 200, { state: st ? st.state : null, updatedAt: st ? st.updatedAt : null, level: stu ? stu.level : null, name: stu ? stu.name : null });
      }
      if (p === '/api/state' && req.method === 'PUT' && !who.admin) {
        const { state } = await readBody(req);
        if (!state || typeof state !== 'object') return json(res, 400, { error: 'state 필요' });
        if (JSON.stringify(state).length > 900_000) return json(res, 413, { error: '기록이 너무 커서 저장할 수 없어요.' });
        db.states[who.code] = { state, updatedAt: nowIso() };
        await persist();
        return json(res, 200, { ok: true, updatedAt: db.states[who.code].updatedAt });
      }

      /* 우리 반 리그 — 같은 반 학생의 스트릭·주간 완료만 (성적 비공개) */
      if (p === '/api/league' && req.method === 'GET' && !who.admin) {
        const me = db.students[who.code];
        if (!me || !me.cls) return json(res, 200, { cls: '', members: [] });
        const members = Object.values(db.students)
          .filter(stu => stu.cls === me.cls)
          .map(stu => {
            const s = summarize(stu.code);
            return { name: stu.name, me: stu.code === who.code, streak: s.streak, week: s.week, today: s.today };
          })
          .sort((a, b) => b.streak - a.streak || b.week - a.week || (b.today ? 1 : 0) - (a.today ? 1 : 0));
        return json(res, 200, { cls: me.cls, members });
      }

      /* 관리자 API */
      if (!who.admin) return json(res, 403, { error: '권한이 없습니다.' });

      /* 학부모 주간 메시지 일괄 생성 */
      if (p === '/api/admin/parent-messages' && req.method === 'GET') {
        const origin = (req.headers['x-forwarded-proto'] || 'http') + '://' + (req.headers.host || 'localhost:' + PORT);
        db.parents = db.parents || {};
        const messages = [];
        for (const stu of Object.values(db.students)) {
          if (!stu.name || !db.states[stu.code]) continue; /* 앱 연동 학생만 */
          if (!stu.ptoken) {
            stu.ptoken = crypto.randomUUID().replace(/-/g, '');
            db.parents[stu.ptoken] = stu.code;
            await persist();
          }
          const s = summarize(stu.code);
          messages.push({
            code: stu.code, name: stu.name, cls: stu.cls || '',
            text: `[WB 진로독서] ${stu.name} 학생 주간 리포트입니다.\n이번 주 ${s.week}회 완독 · ${s.streak}일 연속 읽는 중${s.acc != null ? ` · 문제 정답률 ${s.acc}%` : ''}입니다.\n자세한 내용: ${origin}/parent.html?t=${stu.ptoken}\n— WB 독해력학원 · 웩슬러브레인센터`,
          });
        }
        return json(res, 200, { messages });
      }
      if (p === '/api/admin/overview' && req.method === 'GET') {
        const codes = new Set([...Object.keys(db.students), ...Object.keys(db.states)]);
        return json(res, 200, { students: [...codes].map(summarize), time: nowIso(),
          ...(INHOUSE_ONLY ? { studentApp: 'naesin', localPdfReview: inhouseAccess(req) } : {}) });
      }
      if (p === '/api/admin/students' && req.method === 'POST') {
        const { code, name, grade, cls, level } = await readBody(req);
        const c = String(code || '').trim();
        if (!/^[A-Za-z0-9-]{3,20}$/.test(c)) return json(res, 400, { error: '학생 코드는 영문/숫자 3~20자' });
        /* 'default' 는 내신 반 공통 배정의 scope 키 — 학생 코드로 쓰면 개별 배정과 한 키를 두고 싸운다 */
        if (isReservedCode(c)) return json(res, 400, { error: "'default'는 반 공통 배정에 쓰는 예약어라 학생 코드로 쓸 수 없어요." });
        if (!name) return json(res, 400, { error: '이름 필요' });
        /* 기존 값을 펼쳐서 덮어쓴다 — 통째로 새로 만들면 학부모 토큰·교재 진도가 조용히 지워진다 */
        const prev = db.students[c] || {};
        db.students[c] = { ...prev, code: c, name, grade: grade || '', cls: cls || '', level: level || '', createdAt: prev.createdAt || nowIso() };
        await persistStudentAdmin();
        return json(res, 200, { ok: true, student: db.students[c] });
      }
      /* 반 하나를 등록하려면 폼을 사람 수만큼 채워야 했다 — 명단을 그대로 붙여넣게 한다 */
      if (p === '/api/admin/students/bulk' && req.method === 'POST') {
        const { text, cls, grade, level, prefix, dryRun } = await readBody(req);
        const { rows, errors } = dropReservedRows(parseRoster(text, { cls, grade, level, prefix, existing: Object.keys(db.students) }));
        if (dryRun) return json(res, 200, { rows, errors, dryRun: true });
        let created = 0, updated = 0;
        for (const r of rows) {
          /* 기존 값을 펼쳐서 덮어쓴다 — 통째로 새로 만들면 학부모 토큰·교재 진도가 조용히 지워진다 */
          const prev = db.students[r.code];
          if (prev) updated += 1; else created += 1;
          db.students[r.code] = { ...(prev || {}), code: r.code, name: r.name, grade: r.grade, cls: r.cls,
            level: r.level, createdAt: (prev && prev.createdAt) || nowIso() };
        }
        if (rows.length) await persistStudentAdmin();
        return json(res, 200, { ok: true, created, updated, rows, errors });
      }
      if (p === '/api/admin/pending' && req.method === 'GET') {
        const now = Date.now();
        const items = Object.entries(db.pending || {})
          .filter(([, r]) => r.state === 'waiting' && r.exp > now)
          .map(([nonce, r]) => ({ ...r, nonce }))
          .sort((a, b) => (a.at < b.at ? 1 : -1));
        return json(res, 200, { pending: items });
      }
      if (p === '/api/admin/pending' && req.method === 'POST') {
        const { nonce, action } = await readBody(req);
        if (!['approve', 'deny'].includes(action)) return json(res, 400, { error: '승인 또는 거절을 선택해 주세요.' });
        const rec = db.pending && db.pending[nonce];
        if (!rec || rec.state !== 'waiting' || rec.exp < Date.now()) return json(res, 404, { error: '이미 처리됐거나 만료된 요청입니다.' });
        rec.state = action === 'deny' ? 'denied' : 'approved';
        await persistAuth();
        return json(res, 200, { ok: true, denied: action === 'deny' });
      }

      if (p === '/api/admin/level' && req.method === 'POST') {
        const { code, level } = await readBody(req);
        if (!db.students[code]) return json(res, 404, { error: '학생 없음' });
        if (!['L1', 'L2', 'L3', 'L4'].includes(level)) return json(res, 400, { error: '과정은 L1/L2/L3/L4' });
        db.students[code].level = level;
        db.levelLog.push({ code, level, at: nowIso() });
        await persist();
        return json(res, 200, { ok: true });
      }
      /* 교재 진도 — 강사가 「초1 6강」을 지정하면 학부모 리포트에 그 주 코칭이 실린다 */
      if (p === '/api/admin/textbook' && req.method === 'GET') {
        return json(res, 200, { books: bookIndex(textbook()) });
      }
      /* 교재 원문(코칭) — 서버 저장소 이전분 관리 (워커와 동일 계약) */
      if (p === '/api/admin/textbook-src' && req.method === 'GET') {
        if (!db.textbookSrc) return json(res, 200, { exists: false });
        const sum = sourceSummary(db.textbookSrc.src);
        return json(res, 200, { exists: true, updatedAt: db.textbookSrc.updatedAt || null, version: (db.textbookSrc.src && db.textbookSrc.src.version) || null, books: sum.books });
      }
      if (p === '/api/admin/textbook-src' && req.method === 'PUT') {
        const src = await readBody(req, bodyLimit(p));
        const sum = sourceSummary(src);
        if (sum.errors.length) return json(res, 400, { error: '원문 검증 실패', details: sum.errors.slice(0, 10) });
        db.textbookSrc = { src, updatedAt: nowIso() };
        TB_CACHE = { t: 0, data: null };
        await persist();
        return json(res, 200, { ok: true, updatedAt: db.textbookSrc.updatedAt, version: src.version || null, books: sum.books });
      }
      if (p === '/api/admin/book' && req.method === 'POST') {
        const { code, bookId, lesson } = await readBody(req);
        const stu = db.students[code];
        if (!stu) return json(res, 404, { error: '학생 없음' });
        if (!bookId) { delete stu.book; await persistStudentAdmin(); return json(res, 200, { ok: true, book: null }); }
        const v = validProgress(textbook(), bookId, lesson);
        if (!v.ok) return json(res, 400, { error: v.error });
        stu.book = { bookId, lesson: v.lesson.lesson, at: nowIso() };
        await persistStudentAdmin();
        return json(res, 200, { ok: true, book: stu.book });
      }
      /* 교재 한 권을 통째로 열고 닫는다 — 강 번호가 아니라 confirm-all이라 아래 규칙과 겹치지 않는다 */
      const mAll = p.match(/^\/api\/admin\/textbook\/([A-Za-z0-9-]{1,40})\/confirm-all$/);
      if (mAll && req.method === 'POST') {
        const book = findBook(textbookRaw(), mAll[1]);
        if (!book) return json(res, 404, { error: '없는 교재예요.' });
        const { confirmed } = await readBody(req);
        db.textbook = db.textbook || {};
        const plan = confirmAllPlan(book, db.textbook, !!confirmed);
        const at = nowIso();
        for (const e of plan.entries) db.textbook[e.key] = { ...e.value, at };
        if (plan.entries.length) await persist();
        return json(res, 200, { ok: true, confirmed: !!confirmed, done: plan.done, skipped: plan.skipped, blocked: plan.blocked });
      }

      /* 강사 검수 — 강 하나의 낱말을 통째로 저장한다 */
      const mLesson = p.match(/^\/api\/admin\/textbook\/([A-Za-z0-9-]{1,40})\/(\d{1,3})$/);
      if (mLesson && req.method === 'GET') {
        const v = validProgress(textbook(), mLesson[1], mLesson[2]);
        if (!v.ok) return json(res, 404, { error: v.error });
        return json(res, 200, { book: { id: v.book.id, short: v.book.short || v.book.title }, lesson: v.lesson });
      }
      if (mLesson && req.method === 'POST') {
        const bookId = mLesson[1], lessonNo = +mLesson[2];
        const v = validProgress(textbookRaw(), bookId, lessonNo);
        if (!v.ok) return json(res, 404, { error: v.error });
        const { words, confirmed } = await readBody(req);
        let list = cleanWords(words);
        if (confirmed) {
          const r = readyToConfirm(list);
          if (!r.ok) return json(res, 400, { error: r.error });
          list = r.words;
        }
        db.textbook = db.textbook || {};
        db.textbook[bookId + '#' + lessonNo] = { words: list, confirmed: !!confirmed, at: nowIso() };
        await persist();
        return json(res, 200, { ok: true, words: list, confirmed: !!confirmed });
      }
      if (p === '/api/admin/export' && req.method === 'GET') {
        const day = url.searchParams.get('backup');
        if (day) {
          const snap = getBackup(day);
          if (!snap) return json(res, 404, { error: '해당 날짜의 스냅샷이 없습니다.' });
          return json(res, 200, snap);
        }
        /* 내려받기와 자동 스냅샷이 같은 기록을 담는다 — 구매 팩 본문은 제외한다. */
        return json(res, 200, snapshotBody());
      }
      /* 가져오기 — 운영(KV)에서 뜬 export 를 이 PC 서버로 되읽는다. **읽기 전용 검토용**이다
         (docs/로컬-서버-외부공개-터널.md 결정 ㄱ). 워커에는 이 라우트를 만들지 않는다 —
         운영 데이터를 덮어쓰는 길을 열면 그게 가장 큰 사고다. 여기는 로컬 서버 파일이라
         구조적으로 로컬 전용이다.
         덮어쓰기는 되돌릴 수 없으므로 셋을 요구한다: ① 관리 인증(이 게이트) ② confirm:'replace'
         ③ 덮기 전에 스냅샷. 스냅샷이 실패하면 덮지 않는다 — 되돌릴 길 없이 지우지 않는다. */
      if (p === '/api/admin/import' && req.method === 'POST') {
        const body = await readBody(req, BODY_LIMIT_IMPORT);
        if (!body || typeof body !== 'object') return json(res, 400, { error: '스냅샷 JSON 이 필요합니다.' });
        if (body.confirm !== 'replace') {
          return json(res, 400, { error: "덮어쓰기 확인이 필요합니다 — confirm:'replace' 를 함께 보내세요.", sections: importSections() });
        }
        const snap = body.snapshot && typeof body.snapshot === 'object' ? body.snapshot : body;
        /* 먼저 되돌릴 자리를 만든다. 못 만들면 덮지 않는다. */
        const backupDay = await snapshotNow();
        if (!backupDay) return json(res, 500, { error: '덮기 전 스냅샷을 만들지 못해 중단했습니다. data/backups 쓰기 권한을 확인하세요.' });
        const out = await importSnapshot(snap);
        if (!out.ok) return json(res, 400, { error: out.error, backupDay });
        console.log('[import] ' + out.applied.length + '칸 적용 · 건너뜀 ' + out.skipped.length + ' · 되돌릴 스냅샷 ' + backupDay);
        return json(res, 200, { ok: true, applied: out.applied, skipped: out.skipped, absent: out.absent,
          snapshotSavedAt: out.savedAt, backupDay,
          note: '되돌리려면 GET /api/admin/export?backup=' + backupDay + ' 로 받아 다시 가져오세요.' });
      }
      if (p === '/api/admin/backups' && req.method === 'GET') {
        return json(res, 200, { backups: listBackups() });
      }
      if (p === '/api/admin/backup-now' && req.method === 'POST') {
        const day = await snapshotNow();
        return day ? json(res, 200, { ok: true, day }) : json(res, 500, { error: '백업을 저장하지 못했습니다. 저장 공간과 쓰기 권한을 확인하세요.' });
      }
      if (p === '/api/admin/pub' && req.method === 'POST') {
        const { id, status } = await readBody(req);
        if (!id || typeof id !== 'string' || id.length > 64) return json(res, 400, { error: 'id 필요' });
        if (!['published', 'draft'].includes(status)) return json(res, 400, { error: 'status는 published/draft' });
        db.pubmap = db.pubmap || {};
        db.pubmap[id] = status;
        await persist();
        return json(res, 200, { ok: true, map: db.pubmap });
      }
      /* 퇴원 처리 (워커와 동일) — 학생이 남긴 것을 한 번에 지운다.
         하나라도 빠뜨리면 같은 코드로 새 학생을 등록했을 때 앞 학생 기록이 따라온다. */
      if (p === '/api/admin/students' && req.method === 'DELETE') {
        const { code } = await readBody(req);
        const c = String(code || '').trim();
        if (!/^[A-Za-z0-9-]{3,20}$/.test(c) || isReservedCode(c)) return json(res, 400, { error: '학생 코드 형식이 아닙니다' });
        const out = await deleteStudent(c);
        if (!out) return json(res,404,{error:'학생 없음'});
        if (fs.existsSync(koPaperDbPath())) (await koPapers())('dropStudent',{student:c});
        return json(res,200,{ok:true,...out});
      }

      if (p === '/api/admin/parentlink' && req.method === 'POST') {
        const { code, reset } = await readBody(req);
        const stu = db.students[code];
        if (!stu) return json(res, 404, { error: '학생 없음' });
        db.parents = db.parents || {};
        if (stu.ptoken && !reset) return json(res, 200, { ok: true, token: stu.ptoken });
        if (stu.ptoken) delete db.parents[stu.ptoken];
        const t = crypto.randomUUID().replace(/-/g, '');
        stu.ptoken = t;
        db.parents[t] = stu.code;
        await persist();
        return json(res, 200, { ok: true, token: t });
      }
      const mDetail = p.match(/^\/api\/admin\/student\/([A-Za-z0-9-]+)$/);
      if (mDetail && req.method === 'GET') {
        const code = mDetail[1];
        const st = db.states[code];
        /* 없는 학생이면 404 (워커와 동일) — 200에 student:null 을 주면 관리 화면이 터진다 */
        if (!db.students[code]) return json(res, 404, { error: '학생 없음' });
        return json(res, 200, { summary: summarize(code), student: db.students[code], state: st ? st.state : null, updatedAt: st ? st.updatedAt : null });
      }
      return json(res, 404, { error: 'unknown api' });
    }

    /* 관리 웹 */
    if (p === '/admin/qr.js') return serveFile(res, SHARED_DIR, 'qr.js');
    if (p === '/admin/coverage.js') return serveFile(res, NAESIN_DIR, 'coverage.js');   // 팩 커버리지 순수 로직 — 관리 카드가 학생 앱과 같은 모듈을 쓴다
    if (p === '/admin/readiness.js') return serveFile(res, NAESIN_DIR, 'readiness.js');
    if (p === '/admin/pack-check.js') return serveFile(res, NAESIN_DIR, 'pack-check.js');
    if (p === '/admin/letter.js') return serveFile(res, LETTER_DIR, 'letter.js');   // 관리 편집기 미리보기가 학생 앱과 같은 렌더러를 쓴다
    if (p === '/admin/shapes.js') return serveFile(res, LETTER_DIR, 'shapes.js');   // 도형 놀이 도우미·미리보기
    if (p === '/admin/drills.js') return serveFile(res, LETTER_DIR, 'drills.js');   // 5분 놀이 미리보기
    if (p === '/admin' || p === '/admin/') return serveFile(res, PUB_DIR, 'admin.html');
    if (p.startsWith('/admin/')) return serveFile(res, PUB_DIR, p.slice('/admin/'.length));

    /* 하루브레인 앱 — 팩·대응표·플랜은 여기 없다(/api/haru/*, db.haru 전용). 정답은 어느 정적 파일에도 없다 */
    if (p === '/haru' || p === '/haru/') return serveFile(res, HARU_DIR, 'index.html');
    if (p.startsWith('/haru/')) return serveFile(res, HARU_DIR, p.slice('/haru/'.length));

    /* 브레인레터 앱 — 호 본문은 여기 없다(/api/letter/*, db.letter 전용). issue-sample.json 은 자체 창작 체험 호 */
    if (p === '/letter' || p === '/letter/') return serveFile(res, LETTER_DIR, 'index.html');
    if (p === '/letter/voice.js') return serveFile(res, SHARED_DIR, 'voice.js');       // 읽어 주기 — 배포본은 build-dist 가 복사한다
    if (p === '/letter/trace.js') return serveFile(res, VOCAB_DIR, 'trace.js');        // 한자 따라쓰기 판정(워드브레인과 같은 파일)
    if (p.startsWith('/letter/')) return serveFile(res, LETTER_DIR, p.slice('/letter/'.length));

    /* 내신브레인 앱 — 팩 콘텐츠는 여기 없다(/api/naesin/pack, KV·db 전용) */
    if (p === '/naesin/sw.js') {
      const shell = ['index.html', 'engine.js', 'grade.js', 'gen.js', 'pack-sample.json', 'manifest.webmanifest', 'icon.svg'].map(file => path.join(NAESIN_DIR, file));
      const { source } = stampServiceWorker(path.join(NAESIN_DIR, 'sw.js'), shell.concat(path.join(SHARED_DIR, 'voice.js')), 'wbn-shell');
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
      return res.end(source);
    }
    if (p === '/naesin/voice.js') return serveFile(res, SHARED_DIR, 'voice.js');
    if (p === '/naesin' || p === '/naesin/') return serveFile(res, NAESIN_DIR, 'index.html');
    if (p.startsWith('/naesin/')) return serveFile(res, NAESIN_DIR, p.slice('/naesin/'.length));

    /* 탐구브레인 앱 — 문제지·쪽 그림은 여기 없다(/api/naesin-tg/*, KV·db 전용) */
    if (p === '/naesin-tg' || p === '/naesin-tg/') return serveFile(res, NAESIN_TG_DIR, 'index.html');
    if (p.startsWith('/naesin-tg/')) return serveFile(res, NAESIN_TG_DIR, p.slice('/naesin-tg/'.length));

    /* 국어브레인 앱 — 팩 콘텐츠는 여기 없다(/api/naesin-ko/pack, KV·db 전용) */
    if (p === '/naesin-ko/voice.js') return serveFile(res, SHARED_DIR, 'voice.js');
    if (p === '/naesin-ko' || p === '/naesin-ko/') return serveFile(res, NAESIN_KO_DIR, 'index.html');
    if (p.startsWith('/naesin-ko/')) return serveFile(res, NAESIN_KO_DIR, p.slice('/naesin-ko/'.length));

    /* 어휘브레인 앱 — 단어장은 여기 없다(/api/hanja/book, KV·db 전용). 체험 단어장(book-sample.json)은 자체 창작이라 정적으로 나간다 */
    if (p === '/hanja/voice.js') return serveFile(res, SHARED_DIR, 'voice.js');
    if (p === '/hanja' || p === '/hanja/') return serveFile(res, HANJA_DIR, 'index.html');
    if (p.startsWith('/hanja/')) return serveFile(res, HANJA_DIR, p.slice('/hanja/'.length));
    /* 청크브레인 앱 — 지문·카드는 자체 창작이라 정적 파일로 나간다. 학생 기록만 /api/chunk/* */
    if (p === '/chunk/voice.js') return serveFile(res, SHARED_DIR, 'voice.js');
    if (p === '/chunk' || p === '/chunk/') return serveFile(res, CHUNK_DIR, 'index.html');
    if (p.startsWith('/chunk/')) return serveFile(res, CHUNK_DIR, p.slice('/chunk/'.length));

    /* 워드브레인 앱 */
    if (p === '/voice.js' || p === '/vocab/voice.js') return serveFile(res, SHARED_DIR, 'voice.js');
    if (p === '/vocab' || p === '/vocab/') return serveFile(res, VOCAB_DIR, 'index.html');
    if (p.startsWith('/vocab/')) return serveFile(res, VOCAB_DIR, p.slice('/vocab/'.length));
    /* 어휘 나이 진단 — 공개. 낱말과 뜻만 실린 words.json 말고는 아무것도 안 내보낸다. */
    if (p === '/vocab-age' || p === '/vocab-age/') return serveFile(res, AGE_DIR, 'index.html');
    if (p.startsWith('/vocab-age/')) return serveFile(res, AGE_DIR, p.slice('/vocab-age/'.length));

    /* 버전 — 발행 상태가 바뀌면 값도 바뀌어야 학생 기기 캐시가 갱신된다 (워커와 동일) */
    if (p === '/version.json') {
      try {
        const base = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'version.json'), 'utf8')).v || '0';
        const map = db.pubmap || {};
        const keys = Object.keys(map).sort();
        if (!keys.length) return json(res, 200, { v: base });
        let h = 0;
        for (const k of keys) { const s2 = k + ':' + map[k]; for (let i = 0; i < s2.length; i++) h = (h * 31 + s2.charCodeAt(i)) | 0; }
        return json(res, 200, { v: base + '-' + Math.abs(h).toString(36) });
      } catch (e) { /* 아래 정적 서빙으로 */ }
    }

    /* 발행 오버라이드 — 전체본과 학년대별 분할본 모두 (워커와 동일).
       분할본은 ?v= 로 버전이 붙어 오므로 오버라이드를 적용해도 캐시 헤더를 유지한다. */
    if (/^\/articles-L[1-4]\.json$/.test(p) && db.pubmap && Object.keys(db.pubmap).length) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(APP_DIR, p.slice(1)), 'utf8'));
        (data.articles || []).forEach(a => { if (db.pubmap[a.id]) a.status = db.pubmap[a.id]; });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=604800' });
        res.end(JSON.stringify(data));
        return;
      } catch (e) { /* 아래 정적 서빙으로 */ }
    }

    /* 한자 카드도 같은 규칙 (워커와 동일) — 내린 지문의 낱말이 카드에 남지 않도록
       낱말에 붙은 aid로 걸러 낸다. */
    if (p === '/hanja.json' && db.pubmap && Object.keys(db.pubmap).length) {
      try {
        const down = new Set(Object.keys(db.pubmap).filter(k => db.pubmap[k] !== 'published'));
        if (!down.size) throw new Error('내린 지문 없음');
        const data = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'hanja.json'), 'utf8'));
        data.families = (data.families || [])
          .map(f => ({ ...f, words: (f.words || []).filter(w => !down.has(w.aid)) }))
          .filter(f => f.words.length >= 2);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=604800' });
        res.end(JSON.stringify(data));
        return;
      } catch (e) { /* 아래 정적 서빙으로 */ }
    }

    /* 발행 오버라이드 적용된 articles.json */
    if (p === '/articles.json' && db.pubmap && Object.keys(db.pubmap).length) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'articles.json'), 'utf8'));
        (data.articles || []).forEach(a => { if (db.pubmap[a.id]) a.status = db.pubmap[a.id]; });
        return json(res, 200, data);
      } catch (e) { /* 파일 문제 시 원본 서빙으로 폴백 */ }
    }

    /* 교재 코칭 원문은 직접 열 수 없다 — WB가 쓴 글이라, 학부모는 자기 아이 링크로만,
       강사는 로그인해서만 본다. 서버·워커는 이 파일을 내부에서 읽어 쓴다. */
    if (p === '/textbook.json') return json(res, 404, { error: 'not found' });

    /* 학생 앱 */
    return serveFile(res, APP_DIR, p === '/' ? 'index.html' : p.slice(1));
  } catch (e) {
    if (e && e.code === 'STORE_WRITE_FAILED') return json(res, 500, { error: e.message, code: e.code });
    if (e && e.code === 'AUTH_REVOKED') return json(res, 401, { error: e.message, code: e.code });
    /* readBody 의 상한 초과는 서버 오류가 아니다 — 413 으로 답하고 남은 몸통은 흘려보낸다 */
    if (e && e.status === 413) { req.resume(); return json(res, 413, { error: '요청이 너무 커서 받을 수 없어요.' }); }
    /* 파싱 예외에는 요청·저장 원문이 섞일 수 있어 응답에 싣지 않는다. */
    json(res, 500, { error: '서버 오류' });
  }
});

/* 밤 9시 물주기 푸시 — 로컬 서버용 1분 폴링 (운영 워커는 크론이 담당) */
let lastPushDay = null;
/* 브레인레터 07:00 새 호 알림 — 로컬 서버용 1분 폴링(운영 워커는 22:00 UTC 크론) */
let lastLetterPushDay = null;
setInterval(async () => {
  const d = new Date();
  if (d.getHours() !== 7 || d.getMinutes() !== 0) return;
  const day = d.toDateString();
  if (lastLetterPushDay === day) return;
  lastLetterPushDay = day;
  try { const r = await pushDueIssues({ store: letterStore, push: VOCAB_PUSH_ENV }); if (r.pushed && r.pushed.length) console.log('[push] 브레인레터 새 호 알림:', JSON.stringify(r)); }
  catch (e) { console.error('[push] 브레인레터 발송 실패:', e.message); }
}, 60000).unref();
setInterval(async () => {
  const d = new Date();
  if (d.getHours() !== 21 || d.getMinutes() !== 0) return;
  const day = d.toDateString();
  if (lastPushDay === day) return;
  lastPushDay = day;
  try {
    const r = await sendNightPushes({ store: vocabStore, push: VOCAB_PUSH_ENV, naesin: naesinStore, hanja: hanjaStore });
    if (r.sent || r.removed) console.log('[push] 밤 9시 알림(워드브레인+내신):', JSON.stringify(r));
  } catch (e) { console.error('[push] 발송 실패:', e.message); }
}, 60000).unref();

server.listen(PORT, HOST, () => {
  setImmediate(() => { kokoro.warm(); void refreshAudio().catch(() => {}); });
  console.log(`WB 진로독서 서버 http://localhost:${server.address().port}`);
  console.log(`  학생 앱: /   워드브레인: /vocab/   관리 웹: /admin   연상 검수함: /admin/vocab-review.html`);
  /* 어느 모드로 떴는지 한 줄로 알린다 — 터널을 붙인 뒤 이 줄을 보고 확인한다. */
  if (ADMIN_ONLY) console.log('  [관리 전용] WB_ADMIN_ONLY=on — 학생 로그인·기존 학생 토큰·가족 API를 허용하지 않습니다');
  if (INHOUSE_ONLY) console.log('  [원내 학습] 외부 학생 접속·구매 원천 반출·외부 AI 추출을 차단합니다');
});
setInterval(() => { void refreshAudio().catch(() => {}); }, 60000).unref();
