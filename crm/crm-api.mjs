// WB 세일즈데스크 API(/api/*). 표준 Request/Response 만 쓴다 — Cloudflare Worker 와 Node 22(테스트·dev-server) 양쪽에서 같은 코드가 돈다.
// node: 모듈은 절대 import 하지 않는다(워커 번들 불가).
//
// 인증: 원장 비밀번호(PBKDF2) → Bearer 토큰, 직원은 1회용 링크 코드 → Bearer 토큰. 토큰은 sha256 만 저장한다(desk 와 같은 방식).
// 문서(crm_documents): leads(리드)·activities(상담·CS·통화 기록, append-only)·credits(소개 크레딧, 원장·append-only)·settings(원장).
// HubSpot: 자동 모드는 새 반영 큐를 승인하고 15분마다 양방향으로 반영한다. 기존 대기 줄은 그대로 보존한다.
//   자동 모드가 꺼져 있으면 빠른 입력 자동 승인 설정·딜 단계 수동 승인 규칙을 따른다.
//   HubSpot 토큰은 env.HUBSPOT_ACCESS_TOKEN(워커 시크릿)으로만 들어온다 — 응답·로그·문서에 넣지 않는다.
import CORE from './crm-core.js';
import { createClient, contactProperties, contactPatchProperties, leadFromContact, applyDealsToLead, dealName, noteBody, noteProperties, HubSpotError } from './hubspot.mjs';
import { SYSTEM_ID, SETTINGS_ID, DOC_ID, PII_ALLOWED_PATHS, json, fail, hasPii, isPlainObject, absent, parseJson, byteLength, changesOf, kstToday, readJson,
  safeEqual, hex, hexBytes, sha256Hex, passwordHash, randomOpaqueValue, randomSlug, loadDoc, loadCollection, loadSettings, writeDocRaw, patchDocFields, enqueueFor, same, findPii, LINK_CODE, CODE_TTL_MS } from './crm-shared.mjs';
import { manageMcpKey } from './mcp-keys.mjs';
import { MCP_OWNER, MCP_PREFIX } from './salesdesk-mcp.mjs';
import { handlePartnerApi, partnerOp } from './partner-api.mjs';
import { handleEumgilResult } from './eumgil-api.mjs';
import { handleMungilBooking } from './mungil-api.mjs';
import { handlePortalApi, portalLinked, portalOwnsContact, portalOwnsDeal, claimHubspot, releaseHubspot, canWriteHubspot, PORTAL_HOLD } from './portal-api.mjs';

const APP_NAME = 'wb-crm';
const ADMIN_ID = 'admin';
const ADMIN_NAME = '원장';
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 72;
const PASSWORD_ITERATIONS = 100000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 5 * 60 * 1000;
const TOKEN_TTL_MS = { admin: 30 * 24 * 60 * 60 * 1000, staff: 180 * 24 * 60 * 60 * 1000 };
const LAST_SEEN_WRITE_GAP_MS = 60 * 1000;
const STAFF_ID = /^[A-Za-z0-9_-]{3,64}$/;
const QUEUE_ID = /^q_[a-z0-9]{12,40}$/;
const COLLECTIONS = new Set(CORE.COLLECTIONS.filter(c => c !== 'staff'));
const RELATIONSHIP_VALIDATORS = { memberships: CORE.validateMembership, programActivities: CORE.validateProgramActivity, programExams: CORE.validateProgramExam, gatherings: CORE.validateGathering };
const MAX_CHANGES = 200;
const MAX_DOC_BYTES = 64 * 1024;
const PUSH_LIMIT_DEFAULT = 10;
const PUSH_LIMIT_MAX = 25;
const PULL_PAGES_PER_CALL = 1;
const PROPS_CACHE_MS = 60 * 60 * 1000;


/* ── 토큰·인증 ───────────────────────────────────────────────────────── */

async function issueToken(env, staffId, role) {
  const token = randomOpaqueValue();
  const now = Date.now();
  await env.DB.prepare('INSERT INTO crm_tokens(token_hash,staff_id,role,created_at,last_seen,revoked) VALUES(?,?,?,?,?,0)')
    .bind(await sha256Hex(token), staffId, role, now, now).run();
  return { token, expiresAt: now + TOKEN_TTL_MS[role] };
}

async function resolveAuth(request, env) {
  const header = String(request.headers.get('Authorization') || '').trim();
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]{1,256})$/i.exec(header);
  if (!match) return null;
  const tokenHash = await sha256Hex(match[1]);
  const row = await env.DB.prepare('SELECT staff_id,role,last_seen FROM crm_tokens WHERE token_hash=? AND revoked=0 LIMIT 1').bind(tokenHash).first();
  if (!row) return null;
  const role = row.role === 'admin' ? 'admin' : 'staff';
  const now = Date.now();
  const lastSeen = Number(row.last_seen || 0);
  if (now - lastSeen > TOKEN_TTL_MS[role]) return null;
  let staffId = ADMIN_ID, name = ADMIN_NAME;
  if (role === 'staff') {
    const staff = await env.DB.prepare('SELECT id,name,active FROM crm_staff WHERE id=? LIMIT 1').bind(String(row.staff_id)).first();
    if (!staff || !Number(staff.active)) return null;
    staffId = String(staff.id); name = String(staff.name);
  }
  if (now - lastSeen > LAST_SEEN_WRITE_GAP_MS) {
    await env.DB.prepare('UPDATE crm_tokens SET last_seen=? WHERE token_hash=? AND last_seen<?').bind(now, tokenHash, now).run();
  }
  return { role, staffId, name, tokenHash };
}

async function adminRow(env) {
  return env.DB.prepare('SELECT password_salt,password_hash,password_iterations,failed_attempts,locked_until FROM crm_admin WHERE id=1').first();
}
async function health(env) {
  let setup = false;
  try { setup = !!(await env.DB.prepare('SELECT id FROM crm_admin WHERE id=1').first()); } catch (error) { setup = false; }
  return json({ ok: true, app: APP_NAME, setup, hubspot: !!env.HUBSPOT_ACCESS_TOKEN, now: Date.now() });
}
function validPassword(v) { return typeof v === 'string' && v.length >= PASSWORD_MIN && v.length <= PASSWORD_MAX; }

async function setup(env, body) {
  if (!body || !validPassword(body.password)) return fail('INVALID', '비밀번호는 8~72자로 입력해 주세요');
  if (await adminRow(env)) return fail('ALREADY_SETUP', '관리자 비밀번호가 이미 있습니다', 409);
  const salt = randomOpaqueValue();
  const hash = await passwordHash(body.password, salt, PASSWORD_ITERATIONS);
  const result = await env.DB.prepare(
    'INSERT OR IGNORE INTO crm_admin(id,password_salt,password_hash,password_iterations,failed_attempts,locked_until,created_at) VALUES(1,?,?,?,0,0,?)'
  ).bind(salt, hash, PASSWORD_ITERATIONS, Date.now()).run();
  if (changesOf(result) === 0) return fail('ALREADY_SETUP', '관리자 비밀번호가 이미 있습니다', 409);
  const issued = await issueToken(env, ADMIN_ID, 'admin');
  return json({ ok: true, role: 'admin', token: issued.token, expiresAt: issued.expiresAt });
}

async function login(env, body) {
  const row = await adminRow(env);
  if (!row) return fail('NOT_SETUP', '관리자 비밀번호를 먼저 만들어 주세요', 409);
  const now = Date.now();
  if (Number(row.locked_until || 0) > now) return fail('LOGIN_LOCKED', '시도 횟수가 많습니다. 5분 후 다시 시도해 주세요', 429);
  const password = body && typeof body.password === 'string' ? body.password : '';
  if (password.length > PASSWORD_MAX) return fail('LOGIN_FAILED', '비밀번호가 맞지 않습니다', 401);
  const hash = await passwordHash(password, row.password_salt, Number(row.password_iterations));
  if (!safeEqual(hash, row.password_hash)) {
    const failures = Number(row.failed_attempts || 0) + 1;
    const locked = failures >= LOGIN_MAX_FAILURES;
    await env.DB.prepare('UPDATE crm_admin SET failed_attempts=?,locked_until=? WHERE id=1').bind(locked ? 0 : failures, locked ? now + LOGIN_LOCK_MS : 0).run();
    return fail('LOGIN_FAILED', '비밀번호가 맞지 않습니다', 401);
  }
  await env.DB.prepare('UPDATE crm_admin SET failed_attempts=0,locked_until=0 WHERE id=1').run();
  const issued = await issueToken(env, ADMIN_ID, 'admin');
  return json({ ok: true, role: 'admin', token: issued.token, expiresAt: issued.expiresAt });
}

async function linkExchange(env, body) {
  const code = body && typeof body.code === 'string' ? body.code.trim() : '';
  if (!LINK_CODE.test(code)) return fail('CODE_INVALID', '연결 코드가 올바르지 않습니다', 401);
  const codeHash = await sha256Hex(code.toLowerCase());
  const now = Date.now();
  const row = await env.DB.prepare('SELECT staff_id,expires_at,consumed_at,revoked FROM crm_codes WHERE code_hash=? LIMIT 1').bind(codeHash).first();
  if (!row || Number(row.revoked) || row.consumed_at !== null || Number(row.expires_at) < now) return fail('CODE_INVALID', '연결 코드가 만료되었거나 이미 사용되었습니다', 401);
  const staff = await env.DB.prepare('SELECT id,name,active FROM crm_staff WHERE id=? LIMIT 1').bind(String(row.staff_id)).first();
  if (!staff || !Number(staff.active)) return fail('STAFF_INACTIVE', '비활성 직원입니다. 원장에게 문의해 주세요', 403);
  const consumed = await env.DB.prepare('UPDATE crm_codes SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL').bind(now, codeHash).run();
  if (changesOf(consumed) === 0) return fail('CODE_INVALID', '연결 코드가 이미 사용되었습니다', 401);
  const issued = await issueToken(env, String(staff.id), 'staff');
  return json({ ok: true, role: 'staff', staffId: String(staff.id), name: String(staff.name), token: issued.token, expiresAt: issued.expiresAt });
}

async function changePassword(env, auth, body) {
  if (auth.role !== 'admin') return fail('FORBIDDEN', '원장만 할 수 있습니다', 403);
  const row = await adminRow(env);
  if (!row) return fail('NOT_SETUP', '관리자 비밀번호를 먼저 만들어 주세요', 409);
  const current = body && typeof body.password === 'string' ? body.password : '';
  if (!body || !validPassword(body.newPassword)) return fail('INVALID', '새 비밀번호는 8~72자로 입력해 주세요');
  const hash = await passwordHash(current, row.password_salt, Number(row.password_iterations));
  // 401 은 클라이언트가 "로그인이 풀렸다"로 보고 세션을 버린다 — 현재 비밀번호 오타는 403 으로 알린다.
  if (!safeEqual(hash, row.password_hash)) return fail('LOGIN_FAILED', '현재 비밀번호가 맞지 않습니다', 403);
  const salt = randomOpaqueValue();
  const next = await passwordHash(body.newPassword, salt, PASSWORD_ITERATIONS);
  await env.DB.batch([
    env.DB.prepare('UPDATE crm_admin SET password_salt=?,password_hash=?,password_iterations=?,failed_attempts=0,locked_until=0 WHERE id=1').bind(salt, next, PASSWORD_ITERATIONS),
    env.DB.prepare('UPDATE crm_tokens SET revoked=1 WHERE staff_id=? AND role=? AND token_hash<>? AND revoked=0').bind(ADMIN_ID, 'admin', auth.tokenHash)
  ]);
  return json({ ok: true });
}

/* ── 직원 ──────────────────────────────────────────────────────────────── */

function staffView(row) { return { id: String(row.id), name: String(row.name), role: 'staff', active: !!Number(row.active) }; }
async function loadStaff(env, staffId) {
  if (!STAFF_ID.test(staffId)) return null;
  return env.DB.prepare('SELECT id,name,role,active,updated_at FROM crm_staff WHERE id=? LIMIT 1').bind(staffId).first();
}
async function listStaff(env) {
  const result = await env.DB.prepare('SELECT id,name,role,active FROM crm_staff ORDER BY active DESC, name, id').all();
  return json({ ok: true, staff: (result.results || []).map(staffView) });
}
function cleanName(value, max) {
  if (typeof value !== 'string') return null;
  const cleaned = value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  return cleaned && cleaned.length <= max ? cleaned : null;
}

async function staffOp(env, auth, body) {
  if (auth.role !== 'admin') return fail('FORBIDDEN', '직원 관리는 원장만 할 수 있습니다', 403);
  const op = body ? String(body.op || '') : '';
  const now = Date.now();
  if (op === 'create') {
    const name = cleanName(body.name, 40);
    if (!name) return fail('INVALID', '이름은 1~40자로 입력해 주세요');
    if (hasPii(name)) return fail('PII', '이름에 전화번호·이메일을 넣을 수 없습니다');
    const id = 'st_' + randomSlug(12);
    await env.DB.prepare('INSERT INTO crm_staff(id,name,role,active,created_at,updated_at) VALUES(?,?,?,1,?,?)').bind(id, name, 'staff', now, now).run();
    return json({ ok: true, staff: { id, name, role: 'staff', active: true } });
  }
  const staffId = body ? String(body.staffId || '') : '';
  const staff = await loadStaff(env, staffId);
  if (!staff) return fail('NOT_FOUND', '직원을 찾을 수 없습니다', 404);
  if (op === 'link') {
    if (!Number(staff.active)) return fail('STAFF_INACTIVE', '비활성 직원에게는 링크를 만들 수 없습니다', 409);
    const code = randomOpaqueValue();
    const expiresAt = now + CODE_TTL_MS;
    await env.DB.prepare('INSERT INTO crm_codes(code_hash,staff_id,expires_at,consumed_at,revoked,created_at) VALUES(?,?,?,NULL,0,?)').bind(await sha256Hex(code), staffId, expiresAt, now).run();
    return json({ ok: true, code, expiresAt, staffId });
  }
  if (op === 'rename') {
    const name = cleanName(body.name, 40);
    if (!name) return fail('INVALID', '이름은 1~40자로 입력해 주세요');
    if (hasPii(name)) return fail('PII', '이름에 전화번호·이메일을 넣을 수 없습니다');
    await env.DB.prepare('UPDATE crm_staff SET name=?,updated_at=? WHERE id=?').bind(name, Math.max(now, Number(staff.updated_at) + 1), staffId).run();
    return json({ ok: true, staff: staffView(Object.assign({}, staff, { name })) });
  }
  if (op === 'activate' || op === 'deactivate') {
    const active = op === 'activate' ? 1 : 0;
    await env.DB.prepare('UPDATE crm_staff SET active=?,updated_at=? WHERE id=?').bind(active, Math.max(now, Number(staff.updated_at) + 1), staffId).run();
    return json({ ok: true, staff: staffView(Object.assign({}, staff, { active })) });
  }
  if (op === 'revoke') {
    const results = await env.DB.batch([
      env.DB.prepare('UPDATE crm_tokens SET revoked=1 WHERE staff_id=? AND role=? AND revoked=0').bind(staffId, 'staff'),
      env.DB.prepare('UPDATE crm_codes SET revoked=1 WHERE staff_id=? AND consumed_at IS NULL AND revoked=0').bind(staffId)
    ]);
    return json({ ok: true, staffId, revokedTokens: changesOf(results[0]), revokedCodes: changesOf(results[1]) });
  }
  return fail('INVALID', '지원하지 않는 직원 작업입니다');
}

/* ── 문서 규칙 ───────────────────────────────────────────────────────── */

function bad(code, error, status) { return { code, error, status: status || 400 }; }
const LEAD_PII_SKIP = new Set([...PII_ALLOWED_PATHS, 'hubspot', 'creditBalanceHs']);

function ruleLeads(data, ctx) {
  const today = kstToday();
  const prev = ctx.previous;
  // 등급 칸이 없는 이전 화면의 저장으로 내부 분류가 지워지지 않게 한다.
  if (prev && !Object.hasOwn(data, 'customerGrade')) data = { ...data, customerGrade: prev.customerGrade };
  if (data.pipeline === 'academy' && CORE.isLegacyAcademyStage(data.stage) && (!prev || prev.pipeline !== 'academy' || prev.stage !== data.stage)) return bad('INVALID', '이전 학원 상태는 새 영업 단계로 선택할 수 없습니다');
  if (prev?.pipeline === 'academy' && CORE.isLegacyAcademyStage(prev.stage) && !data.academyStatus) data = { ...data, academyStatus: CORE.academyStatusOf(prev) };
  const v = CORE.validateLead(data, { today });
  if (!v.ok) return bad('INVALID', v.error);
  const out = v.data;
  if (CORE.mungilStageLocked(prev, out.pipeline, out.stage)) return bad('MUNGIL_STAGE_LOCKED', '예약까지의 검사 단계는 문길에서 관리합니다', 409);
  if (prev?.mungil) out.mungil = prev.mungil;
  if (prev?.pipeline === 'academy' && CORE.isLegacyAcademyStage(prev.stage) && out.pipeline === prev.pipeline && out.stage === prev.stage) {
    out.status = prev.status;
    out.outcome = prev.outcome;
  }
  // hubspot(연결 id)·creditBalanceHs 는 서버가 가진다 — 클라이언트가 보낸 값은 버리고 이전 값을 잇는다. PII 검사도 이 둘은 보지 않는다(HubSpot id 는 숫자열).
  out.hubspot = prev && isPlainObject(prev.hubspot) ? prev.hubspot : {};
  if (prev && prev.creditBalanceHs !== undefined) out.creditBalanceHs = prev.creditBalanceHs;
  const pii = findPii(out, '', LEAD_PII_SKIP);
  if (pii) return bad('PII', pii + ' 에 전화번호·이메일·주민번호 패턴이 있습니다 — 전화는 전화 칸, 이메일은 이메일 칸에만 적어 주세요');
  if (!out.owner) out.owner = prev && prev.owner ? String(prev.owner) : ctx.auth.staffId;
  // 단계가 바뀐 날은 서버 기준으로 찍는다 — 기기 시계가 틀려도 "며칠 머물렀나"가 맞게.
  if (prev && prev.stage === out.stage && prev.pipeline === out.pipeline) out.stageAt = CORE.validYmd(prev.stageAt) ? prev.stageAt : out.stageAt;
  else if (prev) out.stageAt = today;
  if (prev && CORE.validYmd(prev.createdAt)) out.createdAt = prev.createdAt;
  return { data: out };
}

function ruleActivities(data, ctx) {
  if (ctx.exists) return bad('APPEND_ONLY', '기록은 쓴 뒤 바꿀 수 없습니다 — 새 기록을 더해 주세요', 409);
  const v = CORE.validateActivity(data, { today: kstToday() });
  if (!v.ok) return bad('INVALID', v.error);
  const out = v.data;
  const pii = findPii({ text: out.text, from: out.from, to: out.to }, '', null);
  if (pii) return bad('PII', '기록에 전화번호·이메일·주민번호를 적을 수 없습니다 — 전화는 리드의 전화 칸에만');
  out.by = ctx.auth.staffId;
  out.hubspot = {};
  return { data: out };
}

function ruleCredits(data, ctx) {
  if (ctx.auth.role !== 'admin') return bad('FORBIDDEN', '크레딧은 원장만 적습니다', 403);
  if (ctx.exists) return bad('APPEND_ONLY', '크레딧 원장은 바꿀 수 없습니다 — 조정(adjust) 한 줄을 더해 주세요', 409);
  const v = CORE.validateCredit(data, { today: kstToday() });
  if (!v.ok) return bad('INVALID', v.error);
  const out = v.data;
  if (hasPii(out.note)) return bad('PII', '메모에 전화번호·이메일을 적을 수 없습니다');
  out.by = ctx.auth.staffId;
  return { data: out };
}

function sanitizeMap(raw, pipeline, previous) {
  const m = isPlainObject(raw) ? raw : {};
  const stageMap = {};
  const src = isPlainObject(m.stageMap) ? m.stageMap : {};
  CORE.stagesOf(pipeline).forEach(k => { const v = String(src[k] || '').trim(); if (v && v.length <= 40 && /^[A-Za-z0-9_-]+$/.test(v)) stageMap[k] = v; });
  if (pipeline === 'academy') Object.keys(previous?.stageMap || {}).filter(CORE.isLegacyAcademyStage).forEach(k => { stageMap[k] = previous.stageMap[k]; });
  const pipelineId = String(m.pipelineId || '').trim();
  return { pipelineId: /^[A-Za-z0-9_-]{1,40}$/.test(pipelineId) ? pipelineId : '', pipelineLabel: CORE.clean(m.pipelineLabel, 60), stageMap };
}
function ruleSettings(data, ctx) {
  if (ctx.id !== SETTINGS_ID) return bad('INVALID', '설정 문서 id 는 main 하나입니다');
  const hs = isPlainObject(data.hubspot) ? data.hubspot : {};
  const prevHs = ctx.previous && isPlainObject(ctx.previous.hubspot) ? ctx.previous.hubspot : {};
  const offsets = [...new Set((Array.isArray(data.followupOffsets) ? data.followupOffsets : []).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 60))].sort((a, b) => a - b).slice(0, 5);
  const out = {
    orgName: CORE.clean(data.orgName, 40),
    followupOffsets: offsets.length ? offsets : CORE.FOLLOWUP_OFFSETS.slice(),
    hubspot: {
      enabled: hs.enabled !== false,
      autoApproveQuick: !!hs.autoApproveQuick,
      autoSync: prevHs.autoSync === true,
      map: { inspection: sanitizeMap(isPlainObject(hs.map) ? hs.map.inspection : null, 'inspection'), academy: sanitizeMap(isPlainObject(hs.map) ? hs.map.academy : null, 'academy', prevHs.map?.academy) },
      // 포털 정보는 /api/hubspot/status 가 채운다 — 클라이언트 값은 무시
      portal: isPlainObject(prevHs.portal) ? prevHs.portal : {}
    }
  };
  if (hasPii(out.orgName)) return bad('PII', '조직 이름에 전화번호를 넣을 수 없습니다');
  return { data: out };
}
function rulePartners(data, ctx) {
  if (ctx.auth.role !== 'admin') return bad('FORBIDDEN', '파트너 학원 등록·수정은 원장만 합니다', 403);
  const v = CORE.validatePartner(data, { today: kstToday() });
  if (!v.ok) return bad('INVALID', v.error);
  const out = v.data;
  const pii = findPii(out, '', PII_ALLOWED_PATHS);
  if (pii) return bad('PII', pii + ' 에 전화번호·이메일 패턴이 있습니다 — 담당자 전화는 전화 칸에만');
  if (ctx.previous && CORE.validYmd(ctx.previous.createdAt)) out.createdAt = ctx.previous.createdAt;
  return { data: out };
}

/** 나가는 소개 — 직원·원장이 만들고(가정 동의 필수), 이후엔 상태·메모만 바뀐다. 리드·파트너는 만든 뒤 고정. */
function ruleReferrals(data, ctx) {
  const v = CORE.validateReferral(data, { today: kstToday() });
  if (!v.ok) return bad('INVALID', v.error);
  const out = v.data;
  const prev = ctx.previous;
  if (!prev && !out.consent) return bad('CONSENT', '가정의 동의를 받은 뒤 소개할 수 있습니다 — 동의 확인을 켜 주세요');
  if (findPii({ note: out.note, partnerNote: out.partnerNote }, '', null)) return bad('PII', '소개 사유·메모에 전화번호·이메일을 적을 수 없습니다');
  if (prev) { out.leadId = String(prev.leadId); out.partnerId = String(prev.partnerId); out.at = CORE.validYmd(prev.at) ? prev.at : out.at; out.by = String(prev.by || ''); out.consent = true; }
  else out.by = ctx.auth.staffId;
  if (prev && prev.status !== out.status) out.statusAt = kstToday();
  return { data: out };
}
const RULES = { leads: ruleLeads, activities: ruleActivities, credits: ruleCredits, settings: ruleSettings, partners: rulePartners, referrals: ruleReferrals };

async function ruleRelationship(env, c, raw, ctx) {
  const v = RELATIONSHIP_VALIDATORS[c](raw);
  if (!v.ok) return bad('INVALID', v.error);
  const data = v.data, prev = ctx.previous;
  const fixed = c === 'memberships' ? ['leadId', 'program'] : c === 'programActivities' ? ['membershipId', 'month'] : c === 'programExams' ? ['membershipId', 'cycleStart', 'cycleEnd'] : [];
  if (prev && fixed.some(k => prev[k] !== data[k])) return bad('IMMUTABLE', '고객·프로그램·활동 월·검사 회차는 만든 뒤 바꿀 수 없습니다', 409);
  if (c === 'memberships' && ctx.id !== data.leadId + '__' + data.program) return bad('INVALID', '참여 기록 id 는 고객 id와 프로그램으로 고정됩니다');
  if (c === 'programActivities') data.by = ctx.auth.staffId;
  if (c === 'programActivities' && data.status === 'confirmed' && data.date > kstToday()) return bad('INVALID', '미래 날짜의 활동은 완료 확인할 수 없습니다');
  if ('owner' in data) {
    data.owner = data.owner || (prev && prev.owner) || ctx.auth.staffId;
    if (!STAFF_ID.test(data.owner)) return bad('INVALID', '담당자 id 형식이 올바르지 않습니다');
  }
  const text = { note: data.note, evidence: data.evidence, nextAction: data.nextAction, topic: data.topic, place: data.place,
    participants: (data.participants || []).map(p => ({ note: p.note, nextAction: p.nextAction })) };
  if (findPii(text, '', [])) return bad('PII', '관계 기록 본문에 전화번호·이메일·주민번호를 적을 수 없습니다');

  // 참조한 원본도 쓰기 직전 같은 버전인지 확인한다. 검사 확인 뒤 고객이 바뀌거나 삭제되는 경쟁을 막는다.
  const references = [];
  const read = async (collection, id) => {
    const doc = await loadDoc(env, collection, id);
    if (doc) references.push({ c: collection, id, updatedAt: doc.updatedAt });
    return doc && doc.data;
  };
  if (c === 'memberships' && !(await read('leads', data.leadId))) return bad('INVALID', '존재하는 고객을 선택해 주세요');
  let friendCompletion = false;
  if (data.membershipId) {
    const membership = await read('memberships', data.membershipId);
    if (!membership || !(await read('leads', membership.leadId))) return bad('INVALID', '참여 기록 또는 고객이 없습니다');
    if (c === 'programActivities' && membership.program === 'friend' && data.kind !== 'review') return bad('INVALID', '친구맺기는 리뷰 확인만 기록합니다');
    if (c === 'programExams') {
      if (prev && prev.completedDate && prev.completedDate !== data.completedDate) return bad('IMMUTABLE', '완료한 검사 날짜는 지우거나 바꿀 수 없습니다', 409);
      if (data.completedDate && data.completedDate > kstToday()) return bad('INVALID', '미래 날짜를 검사 완료로 기록할 수 없습니다');
      if (membership.program === 'supporter' && data.completedDate && !data.activitiesChecked) return bad('INVALID', '담당자가 활동을 확인한 뒤 검사 완료를 기록해 주세요');
      friendCompletion = membership.program === 'friend' && !!data.completedDate;
    }
  }
  if (c === 'gatherings') {
    for (const participant of data.participants) {
      const lead = await read('leads', participant.leadId);
      if (!lead || !CORE.hasCompletedInspection(lead, kstToday())) return bad('INVALID', '참가자는 검사 실시가 확인된 기존 고객이어야 합니다');
    }
  }
  return { data, references, friendCompletion };
}

/* ── 문서 읽기·쓰기 ─────────────────────────────────────────────────── */

function docView(row) {
  return { c: String(row.collection), id: String(row.id), data: parseJson(row.data) || {}, updatedAt: Number(row.updated_at), updatedBy: String(row.updated_by), deleted: !!Number(row.deleted) };
}
function staffDoc(row) { return { c: 'staff', id: String(row.id), data: staffView(row), updatedAt: Number(row.updated_at), updatedBy: ADMIN_ID, deleted: false }; }

async function readDocs(env, url) {
  const sinceRaw = url.searchParams.get('since');
  const since = sinceRaw === null || sinceRaw === '' ? null : Number(sinceRaw);
  if (since !== null && !Number.isFinite(since)) return fail('INVALID', 'since 는 ms 숫자여야 합니다');
  const where = since === null ? '' : ' WHERE updated_at>?';
  const bindings = since === null ? [] : [since];
  const rows = await env.DB.prepare('SELECT collection,id,data,updated_at,updated_by,deleted FROM crm_documents' + where + ' ORDER BY updated_at, collection, id').bind(...bindings).all();
  const staffRows = await env.DB.prepare('SELECT id,name,role,active,updated_at FROM crm_staff' + where + ' ORDER BY updated_at, id').bind(...bindings).all();
  return json({ ok: true, now: Date.now(), docs: (rows.results || []).map(docView).concat((staffRows.results || []).map(staffDoc)) });
}

function currentView(row) {
  return row ? { data: parseJson(row.data) || {}, updatedAt: Number(row.updated_at), updatedBy: String(row.updated_by), deleted: !!Number(row.deleted) } : null;
}

async function applyChange(env, auth, change, settings) {
  const leadId = change.c === 'leads' ? change.id : ['activities', 'credits'].includes(change.c) ? change.data?.leadId : '';
  if (!leadId || !DOC_ID.test(leadId) || await portalLinked(env, leadId)) return applyChangeLocked(env, auth, change, settings);
  const token = await claimHubspot(env, leadId);
  if (!token) return { status: 409, result: { c: change.c, id: change.id, code: 'SYNC_BUSY', error: '동기화 중입니다. 잠시 후 다시 저장해 주세요' } };
  try { return await applyChangeLocked(env, auth, change, settings); }
  finally { await releaseHubspot(env, leadId, token); }
}

async function applyChangeLocked(env, auth, change, settings) {
  const c = change && typeof change.c === 'string' ? change.c : '';
  const id = change && typeof change.id === 'string' ? change.id : '';
  const item = { c, id };
  const reject = (code, error, status, extra) => ({ status: status || 400, result: Object.assign(item, { error, code }, extra || {}) });
  if (!COLLECTIONS.has(c)) return reject('INVALID', '모르는 컬렉션입니다');
  if (!DOC_ID.test(id)) return reject('INVALID', '문서 id 형식이 올바르지 않습니다');
  const wantDelete = !!change.deleted;
  if (wantDelete && auth.role !== 'admin') return reject('FORBIDDEN', '삭제는 원장만 할 수 있습니다', 403);
  if (wantDelete && c !== 'leads') return reject('APPEND_ONLY', '기록·크레딧·설정은 지우지 않습니다', 409);
  if (c === 'settings' && auth.role !== 'admin') return reject('FORBIDDEN', '설정은 원장만 바꿀 수 있습니다', 403);
  const row = await env.DB.prepare('SELECT data,updated_at,updated_by,deleted FROM crm_documents WHERE collection=? AND id=? LIMIT 1').bind(c, id).first();
  const currentAt = row ? Number(row.updated_at) : 0;
  const relationship = Object.prototype.hasOwnProperty.call(RELATIONSHIP_VALIDATORS, c);
  if ((relationship || (c === 'leads' && settings.hubspot.autoSync)) && (typeof change.expectedUpdatedAt !== 'number' || !Number.isSafeInteger(change.expectedUpdatedAt) || change.expectedUpdatedAt < 0)) return reject('INVALID', '저장 버전 expectedUpdatedAt 숫자가 필요합니다 — 새 기록은 0');
  if (!absent(change.expectedUpdatedAt)) {
    const expected = Number(change.expectedUpdatedAt);
    if (!Number.isFinite(expected) || expected !== currentAt) return reject('STALE', '다른 기기에서 먼저 바뀌었습니다', 409, { current: currentView(row) });
  }
  const exists = !!row && !Number(row.deleted);
  const previous = exists ? parseJson(row.data) : null;
  if (c === 'leads' && row && !exists && !wantDelete &&
      await env.DB.prepare('SELECT 1 FROM crm_mungil_bookings WHERE lead_id=? LIMIT 1').bind(id).first()) {
    return reject('LEAD_DELETED', '삭제된 문길 고객은 다시 저장할 수 없습니다', 409);
  }
  let data = {};
  let relationshipRule;
  if (!wantDelete) {
    if (!isPlainObject(change.data)) return reject('INVALID', 'data 는 객체여야 합니다');
    if (byteLength(JSON.stringify(change.data)) > MAX_DOC_BYTES) return reject('TOO_LARGE', '문서는 64KB 까지입니다', 400);
    const verdict = relationship ? await ruleRelationship(env, c, change.data, { auth, id, exists, previous }) : RULES[c](change.data, { auth, id, exists, previous });
    if (verdict.code) return reject(verdict.code, verdict.error, verdict.status);
    data = verdict.data;
    if (relationship) relationshipRule = verdict;
    // 파트너 연결은 실제 파트너 문서를 가리켜야 한다 — 없는 id 가 붙으면 정산·포털이 엉킨다.
    if (c === 'leads' && data.partnerId && !(await loadDoc(env, 'partners', data.partnerId))) return reject('INVALID', '없는 파트너입니다');
    if (c === 'referrals' && !exists) {
      if (!(await loadDoc(env, 'leads', data.leadId))) return reject('INVALID', '없는 리드입니다');
      const partner = await loadDoc(env, 'partners', data.partnerId);
      if (!partner || partner.data.status !== 'active') return reject('INVALID', '연계 중인 파트너가 아닙니다');
    }
  }
  const updatedAt = Math.max(Date.now(), currentAt + 1);
  if (relationship) {
    const guards = 'NOT EXISTS (SELECT 1 FROM json_each(?) ref WHERE NOT EXISTS (SELECT 1 FROM crm_documents d WHERE d.collection=json_extract(ref.value,\'$.c\') AND d.id=json_extract(ref.value,\'$.id\') AND d.updated_at=json_extract(ref.value,\'$.updatedAt\') AND d.deleted=0))' +
      (relationshipRule.friendCompletion ? ' AND NOT EXISTS (SELECT 1 FROM crm_documents e WHERE e.collection=\'programExams\' AND e.deleted=0 AND e.id<>? AND json_extract(e.data,\'$.membershipId\')=? AND COALESCE(json_extract(e.data,\'$.completedDate\'),\'\')<>\'\')' : '');
    const guardArgs = [JSON.stringify(relationshipRule.references)];
    if (relationshipRule.friendCompletion) guardArgs.push(id, data.membershipId);
    // 새 문서와 기존 문서 모두 DB 문장 자체에서 CAS. 두 직원의 저장이 동시에 도착해도 한 번만 반영된다.
    const saved = row ? await env.DB.prepare('UPDATE crm_documents SET data=?,updated_at=?,updated_by=?,deleted=0 WHERE collection=? AND id=? AND updated_at=? AND ' + guards)
      .bind(JSON.stringify(data), updatedAt, auth.staffId, c, id, currentAt, ...guardArgs).run() :
      await env.DB.prepare('INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted) SELECT ?,?,?,?,?,0 WHERE ' + guards + ' ON CONFLICT(collection,id) DO NOTHING')
        .bind(c, id, JSON.stringify(data), updatedAt, auth.staffId, ...guardArgs).run();
    if (!changesOf(saved)) {
      if (relationshipRule.friendCompletion) {
        const completed = await env.DB.prepare('SELECT id FROM crm_documents WHERE collection=\'programExams\' AND deleted=0 AND id<>? AND json_extract(data,\'$.membershipId\')=? AND COALESCE(json_extract(data,\'$.completedDate\'),\'\')<>\'\' LIMIT 1').bind(id, data.membershipId).first();
        if (completed) return reject('DUPLICATE', '친구맺기 검사는 이미 1회 완료 기록이 있습니다', 409);
      }
      const current = await env.DB.prepare('SELECT data,updated_at,updated_by,deleted FROM crm_documents WHERE collection=? AND id=? LIMIT 1').bind(c, id).first();
      return reject('STALE', '다른 기기에서 관계 기록 또는 참조 고객이 바뀌었습니다. 새로고침 후 확인해 주세요', 409, { current: currentView(current) });
    }
  } else {
    const saved = row ? await env.DB.prepare('UPDATE crm_documents SET data=?,updated_at=?,updated_by=?,deleted=? WHERE collection=? AND id=? AND updated_at=?')
      .bind(JSON.stringify(data), updatedAt, auth.staffId, wantDelete ? 1 : 0, c, id, currentAt).run() :
      await env.DB.prepare('INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted) VALUES(?,?,?,?,?,?) ON CONFLICT(collection,id) DO NOTHING')
        .bind(c, id, JSON.stringify(data), updatedAt, auth.staffId, wantDelete ? 1 : 0).run();
    if (!changesOf(saved)) {
      const current = await env.DB.prepare('SELECT data,updated_at,updated_by,deleted FROM crm_documents WHERE collection=? AND id=? LIMIT 1').bind(c, id).first();
      return reject('STALE', '다른 기기에서 먼저 바뀌었습니다. 다시 확인해 주세요', 409, { current: currentView(current) });
    }
  }
  if (wantDelete) {
    // 지운 리드의 반영 줄은 더 보낼 것이 없다 — 반려로 닫는다. 연결표는 남겨 둔다(가져오기가 같은 연락처를 새 리드로 되살리지 않게).
    await env.DB.prepare('UPDATE crm_sync_queue SET status=\'rejected\',error=?,decided_at=?,decided_by=?,updated_at=MAX(?,created_at) WHERE lead_id=? AND status IN (\'pending\',\'approved\')')
      .bind('리드 삭제', updatedAt, auth.staffId, updatedAt, id).run();
  }
  let queued = 0;
  if (!wantDelete && !relationship && settings.hubspot.enabled) queued = await enqueueFor(env, auth, settings, c, id, previous, data);
  return { status: 200, result: Object.assign(item, { updatedAt, queued }) };
}

async function writeDocs(env, auth, body) {
  const changes = body && Array.isArray(body.changes) ? body.changes : null;
  if (!changes) return fail('INVALID', 'changes 배열이 필요합니다');
  if (changes.length > MAX_CHANGES) return fail('INVALID', '한 번에 ' + MAX_CHANGES + '건까지 보낼 수 있습니다');
  const settings = await loadSettings(env);
  const results = [];
  let first = null;
  for (const change of changes) {
    const outcome = await applyChange(env, auth, isPlainObject(change) ? change : {}, settings);
    results.push(outcome.result);
    if (outcome.status !== 200 && !first) first = outcome;
  }
  const now = Date.now();
  if (!first) return json({ ok: true, now, results });
  return json({ ok: false, now, results, code: first.result.code, error: first.result.error }, first.status);
}

/* ── HubSpot 반영 큐 ──────────────────────────────────────────────────── */

function queueView(row, includeApproval = false) {
  const payload = parseJson(row.payload) || {};
  if (includeApproval !== true) delete payload._approval;
  return {
    id: String(row.id), leadId: String(row.lead_id), kind: String(row.kind), track: String(row.track), status: String(row.status),
    payload, result: row.result ? parseJson(row.result) : null, error: row.error ? String(row.error) : '',
    attempts: Number(row.attempts || 0), createdAt: Number(row.created_at), createdBy: String(row.created_by),
    decidedAt: row.decided_at ? Number(row.decided_at) : 0, decidedBy: row.decided_by ? String(row.decided_by) : '', doneAt: row.done_at ? Number(row.done_at) : 0
  };
}
async function queueCounts(env) {
  const rows = await env.DB.prepare('SELECT status, COUNT(*) AS n FROM crm_sync_queue GROUP BY status').all();
  const out = { pending: 0, approved: 0, done: 0, failed: 0, rejected: 0 };
  (rows.results || []).forEach(r => { out[String(r.status)] = Number(r.n); });
  return out;
}
const QUEUE_REVIEW_ROWS = `SELECT q.*, v.snapshot FROM crm_sync_queue q
  LEFT JOIN crm_hs_approval_values v ON v.id=q.id`;
const QUEUE_UNLOCKED = `NOT EXISTS (SELECT 1 FROM crm_hs_inflight h
  WHERE h.lead_id=crm_sync_queue.lead_id AND h.expires_at>?)`;
const QUEUE_NO_PORTAL = `NOT EXISTS (SELECT 1 FROM crm_portal_links p WHERE p.lead_id=crm_sync_queue.lead_id)`;
const QUEUE_REVIEW_NOTE = '승인 당시 정보와 달라졌습니다. 다시 검토해 주세요';

function queueVersion(row, writes) {
  return sha256Hex(JSON.stringify([row.id, row.updated_at, row.payload, row.snapshot, writes]));
}

async function queueReviewContext(env, refresh = false) {
  const settings = await loadSettings(env);
  const client = hubspotClient(env);
  if (refresh && client) {
    try { return { settings, available: await availableProperties(env, client, false) }; }
    catch { /* 연결 오류 중에도 큐는 검토할 수 있고 전송 전에 속성을 다시 확인한다. */ }
  }
  const cached = await kvGet(env, 'hs:props');
  return { settings, available: Array.isArray(cached?.names) ? new Set(cached.names) : undefined };
}

function retryNeedsReview(row, { settings, available }) {
  const current = parseJson(row.snapshot);
  const approved = parseJson(row.payload)?._approval;
  if (!current?.lead || !approved?.lead || !approved.extra) return true;
  current.at = approved.at;
  const { writes, ...source } = approved;
  if (!same(current, source)) return true;
  if (!writes) return !!row.decided_by;
  return !same(writes, queueWrites(queueView(row), current, settings, available).writes);
}

async function listQueue(env, auth, url) {
  const status = String(url.searchParams.get('status') || '');
  const leadId = String(url.searchParams.get('leadId') || '');
  const where = [], bind = [];
  if (status) { if (!CORE.SYNC_STATUS.includes(status)) return fail('INVALID', '모르는 상태입니다'); where.push('q.status=?'); bind.push(status); }
  if (leadId) { if (!DOC_ID.test(leadId)) return fail('INVALID', '리드 id 형식'); where.push('q.lead_id=?'); bind.push(leadId); }
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 300);
  const review = auth.role === 'admin';
  const rows = await env.DB.prepare((review ? QUEUE_REVIEW_ROWS : 'SELECT q.* FROM crm_sync_queue q') +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY q.created_at DESC, q.id DESC' +
    (review && status === 'pending' ? '' : ' LIMIT ' + Math.floor(limit))).bind(...bind).all();
  const context = review && rows.results.some(row => row.status === 'pending' || row.status === 'failed')
    ? await queueReviewContext(env, status === 'pending') : null;
  const items = await Promise.all((rows.results || []).map(async row => {
    const item = queueView(row);
    if (review && row.status === 'pending' && row.snapshot) {
      const snapshot = parseJson(row.snapshot);
      const { writes } = queueWrites(item, snapshot, context.settings, context.available);
      item.version = await queueVersion(row, writes);
      item.preview = { ...snapshot, writes };
    }
    if (review && row.status === 'failed' && !/^UNCERTAIN/.test(item.error)) item.needsReview = retryNeedsReview(row, context);
    return item;
  }));
  return json({ ok: true, items, counts: await queueCounts(env) });
}

async function approveQueue(env, auth, body, now) {
  const items = body.items;
  if (!Array.isArray(items) || !items.length || items.length > 100 || items.some(i =>
    typeof i?.id !== 'string' || !QUEUE_ID.test(i.id) || typeof i.version !== 'string' || !/^[a-f0-9]{64}$/.test(i.version))) {
    return fail('INVALID', '검토한 항목의 판이 필요합니다. 다시 확인해 주세요');
  }
  const versions = new Map(items.map(i => [i.id, i.version]));
  if (versions.size !== items.length) return fail('INVALID', '같은 승인 대상이 중복되었습니다');
  const rows = await env.DB.prepare(QUEUE_REVIEW_ROWS + ` WHERE q.id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify([...versions.keys()])).all();
  const { settings, available } = await queueReviewContext(env, true);
  let changed = 0, stale = items.length - rows.results.length, held = 0;
  for (const row of rows.results) {
    if (row.status !== 'pending' || !row.snapshot) {
      stale++;
      continue;
    }
    const snapshot = parseJson(row.snapshot);
    const { writes } = queueWrites(queueView(row), snapshot, settings, available);
    if (versions.get(row.id) !== await queueVersion(row, writes)) {
      stale++;
      continue;
    }
    if (await portalLinked(env, row.lead_id)) {
      if (body.op === 'approve') return fail('PORTAL_LINKED', PORTAL_HOLD, 409);
      held++;
      continue;
    }
    // 검토한 원본을 같은 SQL 문에서 대조하고 화면과 같은 전송 속성을 고정한다.
    const r = await env.DB.prepare(`UPDATE crm_sync_queue SET status='approved',decided_at=?,decided_by=?,error=NULL,
      payload=json_set(payload,'$._approval',json(?)),updated_at=MAX(?,updated_at+1)
      WHERE id=? AND status='pending' AND updated_at=? AND payload=?
      AND (SELECT snapshot FROM crm_hs_approval_values WHERE id=crm_sync_queue.id)=?
      AND ${QUEUE_NO_PORTAL} AND ${QUEUE_UNLOCKED} RETURNING id`)
      .bind(now, auth.staffId, JSON.stringify({ ...snapshot, writes }), now, row.id, row.updated_at, row.payload, row.snapshot, now).all();
    changed += r.results.length;
    stale += 1 - r.results.length;
  }
  return json({ ok: true, changed, stale, held, counts: await queueCounts(env) });
}

async function retryQueue(env, ids, now) {
  const rows = await env.DB.prepare(QUEUE_REVIEW_ROWS + ` WHERE q.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all();
  if (rows.results.some(row => /^UNCERTAIN/.test(row.error || ''))) {
    return fail('UNCERTAIN', '외부 반영 결과가 미확정입니다. HubSpot 원본을 확인한 뒤 처리해 주세요', 409);
  }
  const context = await queueReviewContext(env);
  let changed = 0, review = 0, stale = 0;
  for (const row of rows.results) {
    if (row.status !== 'failed') continue;
    if (await portalLinked(env, row.lead_id)) return fail('PORTAL_LINKED', PORTAL_HOLD, 409);
    const needsReview = retryNeedsReview(row, context);
    let payload = row.payload;
    if (needsReview) {
      const current = parseJson(row.snapshot)?.lead;
      const next = parseJson(payload) || {};
      delete next._approval;
      // 전환용 딜은 자체 단계를 유지하고, 현재 파이프라인의 딜만 최신 단계로 보여 준다.
      if (row.kind === 'deal' && current && current.pipeline === next.pipeline) {
        next.stage = current.stage;
        next.dealName = dealName(current, current.pipeline);
      }
      payload = JSON.stringify(next);
    }
    const r = await env.DB.prepare(`UPDATE crm_sync_queue SET status=?,error=?,payload=?,
      decided_at=?,decided_by=?,updated_at=MAX(?,updated_at+1)
      WHERE id=? AND status='failed' AND updated_at=? AND payload=? AND COALESCE(error,'') NOT LIKE 'UNCERTAIN%'
      AND (SELECT snapshot FROM crm_hs_approval_values WHERE id=crm_sync_queue.id) IS ?
      AND ${QUEUE_NO_PORTAL} AND ${QUEUE_UNLOCKED} RETURNING id`)
      .bind(needsReview ? 'pending' : 'approved', needsReview ? QUEUE_REVIEW_NOTE : null, payload,
        needsReview ? null : row.decided_at, needsReview ? null : row.decided_by,
        now, row.id, row.updated_at, row.payload, row.snapshot, now).all();
    if (needsReview) review += r.results.length;
    else changed += r.results.length;
    stale += 1 - r.results.length;
  }
  return json({ ok: true, changed, review, stale, counts: await queueCounts(env) });
}

async function queueOp(env, auth, body) {
  if (auth.role !== 'admin') return fail('FORBIDDEN', 'HubSpot 반영 승인은 원장만 합니다', 403);
  const op = body ? String(body.op || '') : '';
  const now = Date.now();
  if (op === 'approveAll' || op === 'approve') return approveQueue(env, auth, body, now);
  const ids = (body && Array.isArray(body.ids) ? body.ids : []).map(String).filter(x => QUEUE_ID.test(x)).slice(0, 200);
  if (!ids.length) return fail('INVALID', '대상 id 가 없습니다');
  if (op === 'retry') return retryQueue(env, ids, now);
  if (op === 'reject' && body.reviewed !== true && await env.DB.prepare("SELECT id FROM crm_sync_queue WHERE id IN (" + ids.map(() => '?').join(',') + ") AND status='failed' LIMIT 1").bind(...ids).first()) return fail('REVIEW_REQUIRED', 'HubSpot 원본과 로컬 변경을 확인한 뒤 반영 취소를 확인해 주세요', 409);
  const TRANSITION = { reject: ['pending', 'rejected'], unapprove: ['approved', 'pending'] };
  const t = TRANSITION[op];
  if (!t) return fail('INVALID', '지원하지 않는 작업입니다');
  let changed = 0;
  for (const id of ids) {
    const r = await env.DB.prepare('UPDATE crm_sync_queue SET status=?,decided_at=?,decided_by=?,payload=json_remove(payload,\'$._approval\'),updated_at=MAX(?,updated_at+1) WHERE id=? AND (status=? OR (?=1 AND status=\'failed\')) AND NOT EXISTS (SELECT 1 FROM crm_hs_inflight h WHERE h.lead_id=crm_sync_queue.lead_id AND h.expires_at>?) RETURNING id')
      .bind(t[1], now, auth.staffId, now, id, t[0], op === 'reject' ? 1 : 0, now).all();
    changed += r.results.length;
  }
  return json({ ok: true, changed, counts: await queueCounts(env) });
}

/* ── HubSpot 호출 ─────────────────────────────────────────────────────── */

const SYNC_LEASE = '$hubspot-sync';
const SYNC_INTERVAL_MINUTES = 15;
async function holdsSyncLease(env) {
  const guard = env.HUBSPOT_SYNC_GUARD;
  return !!guard && !guard.signal.aborted && await canWriteHubspot(env, SYNC_LEASE, guard.token);
}
async function withSyncLease(env, fn) {
  if (env.HUBSPOT_SYNC_GUARD) return fn(env);
  const token = await claimHubspot(env, SYNC_LEASE);
  if (!token) return { ok: false, code: 'SYNC_BUSY', error: '동기화가 이미 진행 중입니다' };
  const guarded = { ...env, HUBSPOT_SYNC_GUARD: { token, signal: AbortSignal.timeout(90000), lastRequestAt: 0, requests: 0 } };
  try { return await fn(guarded); }
  finally { await releaseHubspot(env, SYNC_LEASE, token); }
}
function hubspotClient(env, guarded) {
  if (!env.HUBSPOT_ACCESS_TOKEN) return null;
  const fetchImpl = typeof env.HUBSPOT_FETCH === 'function' ? env.HUBSPOT_FETCH : globalThis.fetch;
  return createClient({ token: env.HUBSPOT_ACCESS_TOKEN, fetch: async (url, init) => {
    const globalGuard = env.HUBSPOT_SYNC_GUARD;
    if (globalGuard) {
      globalGuard.signal.throwIfAborted();
      if (globalGuard.requests >= 40) throw Object.assign(new Error('TIME_BUDGET'), { code: 'TIME_BUDGET' });
      globalGuard.requests++;
      const renewed = await env.DB.prepare('UPDATE crm_hs_inflight SET expires_at=? WHERE lead_id=? AND token=? AND expires_at>?')
        .bind(Date.now() + 120000, SYNC_LEASE, globalGuard.token, Date.now()).run();
      if (!changesOf(renewed)) throw new Error('SYNC_BUSY');
      if (!env.HUBSPOT_FETCH) await new Promise(resolve => setTimeout(resolve, Math.max(0, 220 - (Date.now() - globalGuard.lastRequestAt))));
      globalGuard.lastRequestAt = Date.now();
    }
    if (guarded) {
      guarded.signal.throwIfAborted();
      if (!await canWriteHubspot(env, guarded.leadId, guarded.token)) throw new Error(PORTAL_HOLD);
      const isWrite = (init.method === 'POST' && /\/crm\/v3\/objects\/(contacts|deals|notes)$/.test(new URL(url).pathname)) || (init.method === 'PATCH' && /\/crm\/v3\/objects\/(contacts|deals|notes)\/[^/]+$/.test(new URL(url).pathname));
      if (isWrite) guarded.didWrite = true;
      guarded.currentWrite = isWrite;
    }
    const signals = [init.signal, globalGuard?.signal, guarded?.signal].filter(Boolean);
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.any(signals) });
    if (guarded?.currentWrite && response.ok) guarded.writeSucceeded = true;
    return response;
  }, base: env.HUBSPOT_API_BASE || undefined });
}

async function kvGet(env, key) {
  const row = await env.DB.prepare('SELECT value FROM crm_kv WHERE key=?').bind(key).first();
  return row ? parseJson(row.value) : null;
}
async function kvSet(env, key, value) {
  await env.DB.prepare('INSERT INTO crm_kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
    .bind(key, JSON.stringify(value), Date.now()).run();
}
/** 포털에 있는 연락처 속성 이름 — 1시간 캐시(없는 속성을 쓰면 400 이라 매번 확인하되 매 호출마다 묻지는 않는다). */
async function availableProperties(env, client, force) {
  const cached = await kvGet(env, 'hs:props');
  if (!force && cached && Array.isArray(cached.names) && Date.now() - Number(cached.at || 0) < PROPS_CACHE_MS) return new Set(cached.names);
  const check = await client.checkProperties();
  await kvSet(env, 'hs:props', { names: [...check.available], at: Date.now() });
  return check.available;
}
function hsError(error) {
  const code = error?.code || (error?.status === 401 || error?.status === 403 ? 'HUBSPOT_AUTH' : error?.status === 429 ? 'HUBSPOT_RATE' : 'HUBSPOT');
  const known = ['PORTAL_LINKED', 'UNMAPPED', 'LEGACY_STAGE', 'LINKED', 'REMOTE_CONFLICT', 'REMOTE_BASELINE', 'CONTACT_IDENTITY_REQUIRED', 'SYNC_BUSY', 'UNCERTAIN'];
  const prefix = known.find(k => String(error?.message || '').startsWith(k));
  const safe = prefix || code;
  const messages = { HUBSPOT_AUTH: 'HubSpot 연결 권한을 확인해 주세요', HUBSPOT_RATE: 'HubSpot 호출 한도로 다음 주기에 다시 확인합니다',
    PORTAL_LINKED: PORTAL_HOLD, UNMAPPED: '단계 매핑을 확인해 주세요', LEGACY_STAGE: '이전 학원 상태입니다. 고객의 영업 단계와 기존 전송을 확인해 주세요', LINKED: '다른 고객에 연결된 연락처입니다', REMOTE_CONFLICT: 'HubSpot에도 변경이 있습니다. 원본을 대조해 주세요',
    REMOTE_BASELINE: '동기화 기준이 없습니다. 기존 큐 검토 후 먼저 가져오기를 실행해 주세요', CONTACT_IDENTITY_REQUIRED: '새 HubSpot 연락처를 만들려면 보호자 이름 또는 이메일을 입력한 뒤 다시 시도해 주세요', SYNC_BUSY: '동기화가 이미 진행 중입니다', UNCERTAIN: '외부 반영 결과가 미확정입니다. 원본 확인이 필요합니다' };
  return { code: safe, error: messages[safe] || 'HubSpot 요청을 완료하지 못했습니다', status: Number(error?.status) || 0 };
}

async function hubspotStatus(env) {
  const client = hubspotClient(env);
  const counts = await queueCounts(env);
  const pull = await kvGet(env, 'hs:pull');
  const settings = await loadSettings(env);
  const automation = await automationStatus(env, settings);
  if (!client) return json({ ok: true, connected: false, reason: 'no_token', queue: counts, pull, automation, portal: settings.hubspot.portal, map: settings.hubspot.map });
  try {
    const s = await client.status();
    const portal = { portalId: s.portalId, uiDomain: s.uiDomain, timeZone: s.timeZone, checkedAt: Date.now() };
    // 화면이 "HubSpot 에서 열기" 링크를 만들 수 있게 포털 정보를 설정 문서에 심는다(토큰은 아니다).
    const doc = await loadDoc(env, 'settings', SETTINGS_ID);
    const cur = doc ? doc.data : { orgName: '', followupOffsets: CORE.FOLLOWUP_OFFSETS.slice(), hubspot: { enabled: true, autoApproveQuick: false, map: {} } };
    const hs = Object.assign({}, isPlainObject(cur.hubspot) ? cur.hubspot : {});
    const strip = x => (isPlainObject(x) ? { portalId: x.portalId, uiDomain: x.uiDomain, timeZone: x.timeZone } : null);
    if (!doc) await writeDocRaw(env, 'settings', SETTINGS_ID, { ...cur, hubspot: { ...hs, portal } }, SYSTEM_ID);
    else if (!same(strip(hs.portal), strip(portal))) await patchDocFields(env, 'settings', SETTINGS_ID, current => ({ ...current, hubspot: { ...current.hubspot, portal } }), SYSTEM_ID);
    return json({ ok: true, connected: true, portal, via: s.via, queue: counts, pull, automation, map: settings.hubspot.map });
  } catch (error) {
    const e = hsError(error);
    return json({ ok: true, connected: false, reason: e.code, error: e.error, queue: counts, pull, automation, portal: settings.hubspot.portal, map: settings.hubspot.map });
  }
}

async function hubspotPipelines(env) {
  const client = hubspotClient(env);
  if (!client) return fail('HUBSPOT_NO_TOKEN', 'HubSpot 토큰이 등록되지 않았습니다', 409);
  try {
    const pipelines = await client.pipelines();
    const suggested = {};
    CORE.PIPELINES.forEach(p => { suggested[p] = CORE.autoMapPipeline(pipelines, p); });
    return json({ ok: true, pipelines, suggested });
  } catch (error) { const e = hsError(error); return fail(e.code, e.error, 502); }
}

async function hubspotProperties(env, method) {
  const client = hubspotClient(env);
  if (!client) return fail('HUBSPOT_NO_TOKEN', 'HubSpot 토큰이 등록되지 않았습니다', 409);
  try {
    if (method === 'POST') {
      const made = await client.ensureProperties();
      await kvSet(env, 'hs:props', { names: [...new Set(made.present)], at: Date.now() });
      return json({ ok: true, created: made.created, failed: made.failed, present: made.present });
    }
    const check = await client.checkProperties();
    await kvSet(env, 'hs:props', { names: [...check.available], at: Date.now() });
    return json({ ok: true, present: check.present, missing: check.missing });
  } catch (error) { const e = hsError(error); return fail(e.code, e.error, 502); }
}

/* ── push: 승인된 큐 → HubSpot ─────────────────────────────────────────── */

async function linkOf(env, leadId) {
  const row = await env.DB.prepare('SELECT contact_id FROM crm_hs_links WHERE lead_id=?').bind(leadId).first();
  return row ? String(row.contact_id) : '';
}
async function saveLink(env, contactId, leadId) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM crm_hs_links WHERE lead_id=? AND contact_id<>?').bind(leadId, contactId),
    env.DB.prepare('INSERT INTO crm_hs_links(contact_id,lead_id,linked_at) VALUES(?,?,?) ON CONFLICT(contact_id) DO UPDATE SET lead_id=excluded.lead_id,linked_at=excluded.linked_at').bind(contactId, leadId, Date.now())
  ]);
}
/** 리드에 HubSpot 연락처를 보장한다 — 연결표 → 전화·이메일로 찾기 → 만들기. 돌려주는 값 { contactId, created }. */
async function leadOfContact(env, contactId) {
  const row = await env.DB.prepare('SELECT lead_id FROM crm_hs_links WHERE contact_id=?').bind(String(contactId)).first();
  return row ? String(row.lead_id) : '';
}
/** 리드 문서의 hubspot 부분만 고친다(CAS) — HubSpot 왕복 사이에 직원이 고친 다른 필드를 덮지 않는다. */
async function patchLeadHubspot(env, lead, patch) {
  const next = await patchDocFields(env, 'leads', lead.id, cur => Object.assign(cur, { hubspot: Object.assign({}, isPlainObject(cur.hubspot) ? cur.hubspot : {}, patch, { syncedAt: Date.now() }) }), SYSTEM_ID);
  if (next) lead.hubspot = next.hubspot;
  return next;
}
// 연락처 연결 여부는 전송 시점에 확정되므로 생성과 수정 양쪽의 속성을 미리 보여 준다.
function queueWrites(item, approval, settings, available) {
  const { lead, activity, byName, at } = approval;
  const extra = { ...approval.extra };
  if (extra.partnerName == null) delete extra.partnerName;
  const writes = { contactCreate: contactProperties(lead, extra, available) };
  let pipeline, stage;
  if (item.kind === 'contact') {
    writes.contactUpdate = contactPatchProperties(lead, extra, available, item.payload.fields);
  }
  if (item.kind === 'deal') {
    const p = item.payload;
    pipeline = CORE.PIPELINES.includes(p.pipeline) ? p.pipeline : lead.pipeline;
    stage = CORE.stagesOf(pipeline).includes(p.stage) ? p.stage : lead.stage;
    const map = settings.hubspot.map[pipeline];
    const stageId = map?.stageMap?.[stage];
    if (map?.pipelineId && stageId) {
      writes.dealUpdate = { pipeline: map.pipelineId, dealstage: stageId };
      if (CORE.isClosed(stage)) writes.dealUpdate.closedate = String(at);
      writes.dealCreate = { dealname: String(p.dealName || dealName(lead, pipeline)), ...writes.dealUpdate };
    }
  }
  if (item.kind === 'note' && activity) {
    const atMs = CORE.validYmd(activity.at) ? new Date(activity.at + 'T09:00:00+09:00').getTime() : at;
    writes.note = noteProperties(noteBody(activity, byName), Number(activity.ts) || atMs);
  }
  return { writes, pipeline, stage };
}

async function ensureContact(env, client, lead, approvedLead, properties) {
  let contactId = await linkOf(env, lead.id) || String(lead.hubspot && lead.hubspot.contactId || '');
  if (contactId) {
    if (await portalOwnsContact(env, contactId)) throw new Error(PORTAL_HOLD);
    return { contactId, created: false };
  }
  const found = await client.findContact(approvedLead.phone, approvedLead.email);
  let created = false;
  const patch = {};
  if (found) {
    if ((await loadSettings(env)).hubspot.autoSync) throw new Error('REMOTE_BASELINE');
    if (await portalOwnsContact(env, found.id)) throw new Error(PORTAL_HOLD);
    // 같은 전화·이메일의 연락처가 이미 다른 리드에 연결돼 있으면(형제 등) 조용히 가로채지 않는다 — 원장이 보고 정한다.
    const owner = await leadOfContact(env, found.id);
    if (owner && owner !== lead.id) throw new Error('LINKED: 같은 전화·이메일의 HubSpot 연락처(' + found.id + ')가 이미 다른 리드(' + owner + ')에 연결돼 있습니다 — 두 리드를 합치거나 이 리드의 전화·이메일을 바꿔 주세요');
    contactId = found.id;
    patch.nameParts = { firstname: String(found.properties.firstname || ''), lastname: String(found.properties.lastname || '') };
  } else {
    // HubSpot 신규 연락처는 이름 또는 이메일이 필요하다. 기존 연락처 연결은 위에서 먼저 확인한다.
    if (![properties.firstname, properties.lastname, properties.email].some(value => String(value || '').trim())) throw new Error('CONTACT_IDENTITY_REQUIRED');
    const made = await client.createContact(properties);
    contactId = made.id;
    created = true;
  }
  patch.contactId = contactId;
  await saveLink(env, contactId, lead.id);
  await patchLeadHubspot(env, lead, patch);
  return { contactId, created };
}

async function processItem(env, client, item, approval, { writes, pipeline, stage }) {
  const doc = await loadDoc(env, 'leads', item.leadId);
  if (!doc) throw new Error('리드가 없습니다(삭제됨)');
  const lead = Object.assign({}, doc.data, { id: item.leadId });
  const approvedLead = approval.lead;
  if (item.kind === 'deal') {
    if (pipeline === 'academy' && (CORE.isLegacyAcademyStage(item.payload.stage) || (!CORE.stagesOf(pipeline).includes(item.payload.stage) && CORE.isLegacyAcademyStage(approvedLead.stage)))) throw new Error('LEGACY_STAGE');
    const existing = lead.hubspot?.deals?.[pipeline]?.dealId;
    if (existing && await portalOwnsDeal(env, String(existing))) throw new Error(PORTAL_HOLD);
  }
  if (item.kind === 'deal' && !writes.dealUpdate) throw new Error('UNMAPPED');
  if (item.kind === 'note' && !writes.note) throw new Error('기록이 없습니다');
  const ensured = await ensureContact(env, client, lead, approvedLead, writes.contactCreate);
  const contactId = ensured.contactId;
  if (item.kind === 'contact') {
    if (ensured.created) return { contactId, action: 'created' };
    const properties = writes.contactUpdate;
    if (Object.keys(properties).length) await client.updateContact(contactId, properties);
    await patchLeadHubspot(env, lead, {});
    return { contactId, action: 'updated' };
  }
  if (item.kind === 'deal') {
    const deals = Object.assign({}, lead.hubspot && lead.hubspot.deals);
    const existing = deals[pipeline] && deals[pipeline].dealId;
    const props = writes.dealUpdate;
    let dealId;
    if (existing) { await client.updateDeal(existing, props); dealId = String(existing); }
    else { const made = await client.createDeal(writes.dealCreate, contactId); dealId = made.id; }
    const entry = { dealId, pipelineId: props.pipeline, stageId: props.dealstage, stage, updatedAt: Date.now() };
    await patchDocFields(env, 'leads', lead.id, cur => {
      const hs = Object.assign({}, isPlainObject(cur.hubspot) ? cur.hubspot : {});
      hs.deals = Object.assign({}, isPlainObject(hs.deals) ? hs.deals : {}, { [pipeline]: entry });
      hs.syncedAt = Date.now();
      return Object.assign(cur, { hubspot: hs });
    }, SYSTEM_ID);
    return { contactId, dealId, action: existing ? 'stage' : 'created', pipeline, stage };
  }
  if (item.kind === 'note') {
    const act = await loadDoc(env, 'activities', String(item.payload.activityId || ''));
    if (!act || !approval.activity) throw new Error('기록이 없습니다');
    if (act.data.hubspot && act.data.hubspot.noteId) return { contactId, noteId: act.data.hubspot.noteId, action: 'already' };
    const note = await client.createNote(writes.note.hs_note_body, writes.note.hs_timestamp, contactId);
    await patchDocFields(env, 'activities', String(item.payload.activityId), cur => Object.assign(cur, { hubspot: { noteId: note.id, syncedAt: Date.now() } }), SYSTEM_ID);
    return { contactId, noteId: note.id, action: 'created' };
  }
  throw new Error('모르는 큐 종류');
}

async function remoteSnapshot(client, contactId, available) {
  const contact = (await client.readContacts([contactId], available))[0];
  if (!contact) throw new Error('REMOTE_CONFLICT');
  const ids = (await client.dealIdsForContacts([contactId]))[contactId] || [];
  const deals = ids.length ? await client.readDeals(ids) : [];
  return { contact, deals };
}
async function fingerprints(contact, deals, version = 2) {
  // HubSpot의 비동기 시각 갱신은 내용 충돌이 아니다. 저장된 v1 기준은 다음 정상 동기화까지 그대로 비교한다.
  const sorted = value => Object.fromEntries(Object.keys(value || {}).filter(key => version === 1 || !['lastmodifieddate', 'hs_lastmodifieddate'].includes(key)).sort().map(key => [key, value[key]]));
  return { fingerprintVersion: version, contactFingerprint: await sha256Hex(JSON.stringify(sorted(contact.properties))),
    dealsFingerprint: await sha256Hex(JSON.stringify(deals.map(d => ({ id: d.id, properties: sorted(d.properties) })).sort((a, b) => a.id.localeCompare(b.id)))) };
}
async function verifyRemoteBaseline(env, client, available, item) {
  const doc = await loadDoc(env, 'leads', item.leadId), hs = doc?.data?.hubspot || {};
  const contactId = await linkOf(env, item.leadId) || hs.contactId;
  if (!contactId) return;
  if (!hs.contactFingerprint || !hs.dealsFingerprint) throw new Error('REMOTE_BASELINE');
  const remote = await remoteSnapshot(client, contactId, available), current = await fingerprints(remote.contact, remote.deals, hs.fingerprintVersion || 1);
  if (current.contactFingerprint !== hs.contactFingerprint || current.dealsFingerprint !== hs.dealsFingerprint) throw new Error('REMOTE_CONFLICT');
}

/** 승인된 줄만 처리하며, 결과를 받기 전에 작업을 미확정 보류해 워커 중단 뒤 중복 생성하지 않는다. */
export async function flushQueue(env, limit) {
  return withSyncLease(env, scoped => flushQueueLocked(scoped, limit));
}
async function flushQueueLocked(env, limit) {
  const client = hubspotClient(env);
  if (!client) return { ok: false, code: 'HUBSPOT_NO_TOKEN', error: 'HubSpot 토큰이 등록되지 않았습니다', done: 0, failed: 0, remaining: 0 };
  const settings = await loadSettings(env);
  if (!settings.hubspot.enabled) return { ok: true, done: 0, failed: 0, remaining: 0, paused: true };
  const n = Math.min(Math.max(Number(limit) || PUSH_LIMIT_DEFAULT, 1), PUSH_LIMIT_MAX);
  let available;
  try { available = await availableProperties(env, client, false); }
  catch (error) { return { ok: false, done: 0, failed: 0, remaining: 0, ...hsError(error) }; }
  const missingApproval = '승인 당시 정보가 없습니다. 다시 검토해 주세요';
  await env.DB.prepare("UPDATE crm_sync_queue SET status='pending',error=?,decided_at=NULL,decided_by=NULL,updated_at=MAX(?,updated_at+1) WHERE status='approved' AND json_type(payload,'$._approval.lead') IS NOT 'object'")
    .bind(missingApproval, Date.now()).run();
  const rows = await env.DB.prepare("SELECT * FROM crm_sync_queue q WHERE status='approved' AND NOT EXISTS (SELECT 1 FROM crm_sync_queue older WHERE older.lead_id=q.lead_id AND older.created_at<q.created_at AND older.status IN ('pending','failed')) ORDER BY created_at LIMIT ?").bind(n).all();
  let done = 0, failed = 0, stopped = '';
  const results = [];
  for (const row of rows.results || []) {
    if (env.HUBSPOT_SYNC_GUARD.signal.aborted || env.HUBSPOT_SYNC_GUARD.requests > 32) { stopped = 'TIME_BUDGET'; break; }
    const item = queueView(row), now = Date.now(), token = await claimHubspot(env, item.leadId);
    if (!token) {
      if (await portalLinked(env, item.leadId)) {
        await env.DB.prepare("UPDATE crm_sync_queue SET status='failed',error=?,updated_at=MAX(?,updated_at+1) WHERE id=? AND status='approved' AND updated_at=?")
          .bind(PORTAL_HOLD, now, item.id, row.updated_at).run();
        failed++;
      }
      continue;
    }
    const claimAt = Math.max(now, Number(row.updated_at) + 1);
    const guard = { leadId: item.leadId, token, signal: AbortSignal.timeout(45000), didWrite: false, writeSucceeded: false };
    try {
      const claimed = await env.DB.prepare("UPDATE crm_sync_queue SET status='failed',error='UNCERTAIN: 작업 결과 확인 필요',updated_at=? WHERE id=? AND status='approved' AND updated_at=? AND NOT EXISTS (SELECT 1 FROM crm_sync_queue older WHERE older.lead_id=crm_sync_queue.lead_id AND older.created_at<crm_sync_queue.created_at AND older.status IN ('pending','failed'))")
        .bind(claimAt, item.id, row.updated_at).run();
      if (!changesOf(claimed)) continue;
      if (item.kind === 'deal' && item.payload.pipeline === 'academy' && CORE.isLegacyAcademyStage(item.payload.stage)) throw new Error('LEGACY_STAGE');
      const approval = parseJson(row.payload)?._approval;
      const plan = approval?.lead && approval.extra ? queueWrites(item, approval, settings, available) : null;
      if (!plan || ((row.decided_by || approval.writes) && !same(approval.writes, plan.writes))) {
        await env.DB.prepare("UPDATE crm_sync_queue SET status='pending',error=?,decided_at=NULL,decided_by=NULL,payload=json_remove(payload,'$._approval'),updated_at=? WHERE id=? AND status='failed' AND updated_at=?")
          .bind(plan && approval.writes ? QUEUE_REVIEW_NOTE : missingApproval, claimAt + 1, item.id, claimAt).run();
        continue;
      }
      const guardedClient = hubspotClient(env, guard);
      const baselineRequired = settings.hubspot.autoSync || !!(await loadDoc(env, 'leads', item.leadId))?.data?.hubspot?.contactFingerprint;
      if (baselineRequired) await verifyRemoteBaseline(env, guardedClient, available, item);
      const result = await processItem(env, guardedClient, item, approval, { ...plan, writes: approval.writes || plan.writes });
      if (baselineRequired) {
        const remote = await remoteSnapshot(guardedClient, result.contactId, available);
        const fp = await fingerprints(remote.contact, remote.deals);
        await patchDocFields(env, 'leads', item.leadId, cur => ({ ...cur, hubspot: { ...cur.hubspot, ...fp } }), SYSTEM_ID);
      }
      const finished = await env.DB.prepare("UPDATE crm_sync_queue SET status='done',result=?,error=NULL,attempts=attempts+1,done_at=?,updated_at=? WHERE id=? AND status='failed' AND updated_at=?")
        .bind(JSON.stringify(result), Date.now(), Math.max(Date.now(), claimAt + 1), item.id, claimAt).run();
      if (changesOf(finished)) { done++; results.push({ id: item.id, ok: true, result }); }
    } catch (error) {
      const e = hsError(error);
      const uncertain = guard.writeSucceeded || (guard.didWrite && (!e.status || e.status >= 500));
      const retryable = !uncertain && ['HUBSPOT_RATE', 'HUBSPOT_AUTH'].includes(e.code);
      await env.DB.prepare("UPDATE crm_sync_queue SET status=?,error=?,attempts=attempts+1,updated_at=? WHERE id=? AND status='failed' AND updated_at=?")
        .bind(retryable ? 'approved' : 'failed', uncertain ? 'UNCERTAIN: 외부 반영 결과 확인 필요' : e.code + ': ' + e.error, Math.max(Date.now(), claimAt + 1), item.id, claimAt).run();
      if (!retryable) failed++; results.push({ id: item.id, ok: false, code: uncertain ? 'UNCERTAIN' : e.code, error: e.error });
      if (retryable) { stopped = e.code; break; }
    } finally { await releaseHubspot(env, item.leadId, token); }
  }
  const counts = await queueCounts(env);
  return { ok: true, done, failed, remaining: counts.approved, stopped, results, counts };
}

/* ── pull: HubSpot 변경분 → 리드 ────────────────────────────────────────── */

async function pullContacts(env, body) {
  const result = await withSyncLease(env, scoped => pullContactsLocked(scoped, body));
  return result instanceof Response ? result : json(result, result.ok ? 200 : 409);
}
async function pullContactsLocked(env, body) {
  const client = hubspotClient(env);
  if (!client) return fail('HUBSPOT_NO_TOKEN', 'HubSpot 토큰이 등록되지 않았습니다', 409);
  const settings = await loadSettings(env), today = kstToday();
  try {
    const available = await availableProperties(env, client, false), saved = await kvGet(env, 'hs:pull') || {}, startedAt = Date.now();
    const full = !!body?.full || (!saved.after && settings.hubspot.autoSync && startedAt - Number(saved.lastFullAt || 0) >= 86400000);
    // 검색 인덱스 지연을 겹쳐 읽고, 진행 중 페이지는 같은 시간 창으로 끝까지 읽는다.
    const continuing = !full && !!saved.after;
    const fullRun = full || (continuing && saved.fullRun === true);
    const since = full ? 0 : continuing ? Number(saved.windowSince ?? saved.since) || 0 : Math.max(0, (Number(saved.since) || 0) - 300000);
    const until = continuing ? Number(saved.windowUntil) || startedAt : startedAt;
    let after = continuing ? String(saved.after) : '', total = 0;
    const retry = new Set((saved.retry || []).map(String));
    const stat = { created: 0, updated: 0, conflicts: 0, invalid: 0, deleted: 0, portalSkipped: 0, unchanged: 0, seen: 0 };
    const count = result => { stat.seen++; const key = { conflict: 'conflicts', portal: 'portalSkipped' }[result] || result; if (key in stat) stat[key]++; };
    const importContact = async (contact, deals) => {
      if (!await holdsSyncLease(env)) throw new Error('SYNC_BUSY');
      if (await portalOwnsContact(env, contact.id)) { retry.delete(contact.id); return 'portal'; }
      let leadId = await leadOfContact(env, contact.id);
      const claimedId = String(contact.properties.wb_crm_lead_id || '');
      if (!leadId && DOC_ID.test(claimedId) && await loadDoc(env, 'leads', claimedId)) leadId = claimedId;
      if (!leadId) leadId = 'hs_' + contact.id;
      if (!DOC_ID.test(leadId)) return 'invalid';
      const token = await claimHubspot(env, leadId);
      if (!token) { if (await portalLinked(env, leadId)) { retry.delete(contact.id); return 'portal'; } retry.add(contact.id); return 'conflict'; }
      try {
        const row = await env.DB.prepare("SELECT data,updated_at,deleted FROM crm_documents WHERE collection='leads' AND id=?").bind(leadId).first();
        if (row && Number(row.deleted)) { retry.delete(contact.id); return 'deleted'; }
        const existing = row ? parseJson(row.data) : null;
        const linkedContact = await linkOf(env, leadId) || existing?.hubspot?.contactId;
        const busy = await env.DB.prepare("SELECT id FROM crm_sync_queue WHERE lead_id=? AND status IN ('pending','approved','failed') LIMIT 1").bind(leadId).first();
        if (busy || (linkedContact && linkedContact !== contact.id)) { retry.add(contact.id); return 'conflict'; }
        let lead = applyDealsToLead(leadFromContact(contact, existing, { today }), deals, settings.hubspot.map);
        if (existing?.mungil) {
          lead.inspection = existing.inspection;
          lead.retestDue = existing.retestDue;
          if (lead.pipeline === 'inspection' && CORE.isMungilBookingStage(lead.stage)) {
            for (const key of ['pipeline', 'stage', 'stageAt', 'status', 'outcome']) lead[key] = existing[key];
          }
        }
        lead.hubspot = { ...lead.hubspot, ...await fingerprints(contact, deals) };
        // 학생 이름이 없는 기존 HubSpot 연락처도 보존한다. 직원·파트너의 저장에는 이 예외를 주지 않는다.
        const v = CORE.validateLead({ ...lead, id: leadId }, { today, allowMissingChildName: true });
        if (!v.ok || findPii(v.data, '', LEAD_PII_SKIP)) { retry.add(contact.id); return 'invalid'; }
        const data = v.data;
        if (!data.owner) data.owner = existing?.owner || ADMIN_ID;
        if (existing?.mungil) data.mungil = existing.mungil;
        if (lead.creditBalanceHs !== undefined) data.creditBalanceHs = lead.creditBalanceHs;
        const comparable = { ...data, hubspot: { ...data.hubspot, syncedAt: existing?.hubspot?.syncedAt } };
        if (existing && same(comparable, existing)) { retry.delete(contact.id); return 'unchanged'; }
        const now = Math.max(Date.now(), Number(row?.updated_at || 0) + 1);
        const guards = "NOT EXISTS (SELECT 1 FROM crm_sync_queue WHERE lead_id=? AND status IN ('pending','approved','failed')) AND NOT EXISTS (SELECT 1 FROM crm_portal_links WHERE lead_id=?) AND EXISTS (SELECT 1 FROM crm_hs_inflight WHERE lead_id=? AND token=? AND expires_at>?)";
        const args = [leadId, leadId, leadId, token, Date.now()];
        const result = row ? await env.DB.prepare("UPDATE crm_documents SET data=?,updated_at=?,updated_by=? WHERE collection='leads' AND id=? AND updated_at=? AND deleted=0 AND " + guards)
          .bind(JSON.stringify(data), now, SYSTEM_ID, leadId, row.updated_at, ...args).run() :
          await env.DB.prepare("INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted) SELECT 'leads',?,?,?,?,0 WHERE " + guards + ' ON CONFLICT(collection,id) DO NOTHING')
            .bind(leadId, JSON.stringify(data), now, SYSTEM_ID, ...args).run();
        if (!changesOf(result)) { retry.add(contact.id); return 'conflict'; }
        await saveLink(env, contact.id, leadId);
        retry.delete(contact.id);
        return existing ? 'updated' : 'created';
      } finally { await releaseHubspot(env, leadId, token); }
    };
    const importBatch = async contacts => {
      const ids = await client.dealIdsForContacts(contacts.map(c => c.id));
      const allIds = Object.values(ids).flat(), deals = allIds.length ? await client.readDeals(allIds) : [];
      const byId = new Map(deals.map(d => [d.id, d]));
      for (let start = 0; start < contacts.length; start += 3) {
        const settled = await Promise.allSettled(contacts.slice(start, start + 3).map(async contact => {
          count(await importContact(contact, (ids[contact.id] || []).map(id => byId.get(id)).filter(Boolean)));
        }));
        const failed = settled.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      }
    };
    // 전체 목록은 딜도 함께 읽으므로 순환·재시도 조회는 완주 뒤 재개해 같은 고객을 두 번 읽지 않는다.
    const lastId = String(saved.linkedAfter || '');
    let linkedAfter = lastId;
    if (!fullRun) {
      let linked = (await env.DB.prepare('SELECT contact_id FROM crm_hs_links WHERE contact_id>? ORDER BY contact_id LIMIT 20').bind(lastId).all()).results || [];
      if (!linked.length && lastId) linked = (await env.DB.prepare('SELECT contact_id FROM crm_hs_links ORDER BY contact_id LIMIT 20').all()).results || [];
      const retryIds = [...retry].slice(0, 10);
      retryIds.forEach(id => { retry.delete(id); retry.add(id); });
      const ids = [...new Set(retryIds.concat(linked.map(r => String(r.contact_id))))];
      if (ids.length) await importBatch(await client.readContacts(ids, available));
      linkedAfter = linked.length ? String(linked[linked.length - 1].contact_id) : '';
    }
    for (let page = 0; page < PULL_PAGES_PER_CALL; page++) {
      const result = fullRun ? await client.listContacts(after, available, 25) : await client.contactsModifiedSince(since, after, available, until, 10);
      total = result.total;
      if (total > 10000) return fail('SEARCH_LIMIT', '검색 범위가 HubSpot 한도를 넘었습니다. 시간 범위를 나누어 가져와야 합니다', 409);
      await importBatch(result.results);
      after = result.after;
      if (!after) break;
    }
    const cursor = { since: after ? since : until, after, windowSince: since, windowUntil: until, at: startedAt,
      retry: [...retry], linkedAfter, fullRun: !!after && fullRun, lastFullAt: fullRun && !after ? startedAt : saved.lastFullAt || 0 };
    if (!await holdsSyncLease(env)) throw new Error('SYNC_BUSY');
    await kvSet(env, 'hs:pull', cursor);
    return json({ ok: true, total, more: !!after, retry: retry.size, cursor, ...stat });
  } catch (error) { const e = hsError(error); return fail(e.code, e.error, 502); }
}

async function automationStatus(env, settings) {
  const saved = await kvGet(env, 'hs:automation') || {};
  const running = !!await env.DB.prepare('SELECT lead_id FROM crm_hs_inflight WHERE lead_id=? AND expires_at>?').bind(SYNC_LEASE, Date.now()).first();
  return { enabled: settings.hubspot.autoSync === true, intervalMinutes: SYNC_INTERVAL_MINUTES, lastRunAt: saved.lastRunAt || 0,
    lastSuccessAt: saved.lastSuccessAt || 0, lastResult: saved.lastResult || null, error: saved.error || '', running };
}
async function validateSyncMapping(env, settings) {
  const client = hubspotClient(env);
  if (!client) return 'HUBSPOT_NO_TOKEN';
  if (!settings.hubspot.enabled) return 'HUBSPOT_DISABLED';
  const pipelines = await client.pipelines();
  const used = new Set();
  for (const pipeline of CORE.PIPELINES) {
    const map = settings.hubspot.map[pipeline], remote = pipelines.find(p => p.id === map?.pipelineId);
    if (!remote || used.has(remote.id)) return 'UNMAPPED';
    used.add(remote.id);
    const stages = new Set();
    for (const stage of CORE.stagesOf(pipeline)) {
      const id = map.stageMap?.[stage];
      if (!id || !remote.stages.some(s => s.id === id) || stages.has(id)) return 'UNMAPPED';
      stages.add(id);
    }
  }
  return '';
}
export async function runHubspotSync(env) {
  return withSyncLease(env, async scoped => {
    const settings = await loadSettings(scoped);
    if (!settings.hubspot.autoSync) return flushQueueLocked(scoped, 2);
    const previous = await kvGet(scoped, 'hs:automation') || {}, lastRunAt = Date.now();
    await kvSet(scoped, 'hs:automation', { ...previous, lastRunAt, error: '' });
    let lastResult, error = '';
    try {
      const invalid = await validateSyncMapping(scoped, settings);
      if (invalid) throw Object.assign(new Error(invalid), { code: invalid });
      const pull = await (await pullContactsLocked(scoped, {})).json();
      if (!pull.ok) throw Object.assign(new Error(pull.code), { code: pull.code });
      const push = await flushQueueLocked(scoped, 2);
      if (!push.ok) throw Object.assign(new Error(push.code), { code: push.code });
      const portalHeld = await scoped.DB.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(q.status='pending'),0) AS pending FROM crm_sync_queue q JOIN crm_portal_links p ON p.lead_id=q.lead_id WHERE q.status IN ('pending','approved')").first();
      lastResult = { pull: { created: pull.created, updated: pull.updated, conflicts: pull.conflicts, invalid: pull.invalid, retry: pull.retry, more: pull.more, portalSkipped: pull.portalSkipped },
        push: { done: push.done, failed: push.failed, remaining: push.remaining, stopped: push.stopped, portalHeld: Number(portalHeld.total) } };
      if (push.failed || push.stopped || pull.invalid || (push.counts?.pending || 0) > Number(portalHeld.pending) || push.counts?.failed || (pull.conflicts && !push.done)) error = '확인이 필요한 동기화 기록이 있습니다';
    } catch (caught) { error = hsError(caught).error; }
    const saved = { lastRunAt, lastSuccessAt: error ? previous.lastSuccessAt || 0 : Date.now(), lastResult: lastResult || previous.lastResult || null, error };
    if (!await canWriteHubspot(scoped, SYNC_LEASE, scoped.HUBSPOT_SYNC_GUARD.token)) return { ok: false, code: 'SYNC_BUSY', error: '동기화 실행 시간이 끝났습니다. 다음 주기에 이어갑니다' };
    await kvSet(scoped, 'hs:automation', saved);
    return { ok: !error, automation: { enabled: true, intervalMinutes: SYNC_INTERVAL_MINUTES, ...saved, running: false } };
  });
}
async function configureHubspotSync(env, body) {
  if (!body || (body.enabled !== undefined && typeof body.enabled !== 'boolean') || (body.run !== undefined && typeof body.run !== 'boolean')) return fail('INVALID', 'enabled·run 은 참 또는 거짓입니다');
  const result = await withSyncLease(env, async scoped => {
    let settings = await loadSettings(scoped);
    if (body.enabled !== undefined) {
      if (body.enabled) {
        const code = await validateSyncMapping(scoped, settings);
        if (code) return fail(code, code === 'UNMAPPED' ? '모든 파이프라인과 상담 단계의 매핑을 확인해 주세요' : 'HubSpot 연결을 먼저 확인해 주세요', 409);
      }
      const doc = await loadDoc(scoped, 'settings', SETTINGS_ID);
      if (!doc) return fail('UNMAPPED', '매핑 설정을 먼저 저장해 주세요', 409);
      await patchDocFields(scoped, 'settings', SETTINGS_ID, cur => ({ ...cur, hubspot: { ...cur.hubspot, autoSync: body.enabled } }), SYSTEM_ID);
      settings = await loadSettings(scoped);
    }
    if (body.run) {
      const run = await runHubspotSync(scoped);
      if (run.automation) return json({ ok: true, automation: run.automation });
    }
    const automation = await automationStatus(scoped, settings);
    return json({ ok: true, automation: { ...automation, running: false } });
  });
  return result instanceof Response ? result : json(result, result.ok ? 200 : 409);
}

/* ── 내보내기 ─────────────────────────────────────────────────────────── */

async function eumgilStats(env, ym) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return fail('MONTH', '조회 월을 확인하세요', 400);
  const [year, month] = ym.split('-').map(Number);
  const start = Date.UTC(year, month - 1, 1, -9);
  const end = Date.UTC(year, month, 1, -9);
  const { results } = await env.DB.prepare(`SELECT product_group, reason, COUNT(*) AS n, SUM(amount) AS amount
    FROM crm_eumgil_results WHERE received_at>=? AND received_at<?
    GROUP BY product_group,reason ORDER BY product_group`).bind(start, end).all();
  const groups = new Map();
  const total = { won: 0, lost: 0, amount: 0, reasons: {} };
  for (const { product_group: group, reason, n, amount } of results) {
    if (!groups.has(group)) groups.set(group, { group, won: 0, lost: 0, amount: 0, reasons: {} });
    for (const row of [total, groups.get(group)]) {
      if (reason) {
        row.lost += n;
        row.reasons[reason] = (row.reasons[reason] || 0) + n;
      } else {
        row.won += n;
        row.amount += amount;
      }
    }
  }
  return json({ ym, total, groups: [...groups.values()] });
}

async function exportAll(env) {
  const rows = await env.DB.prepare('SELECT collection,id,data,updated_at,updated_by,deleted FROM crm_documents ORDER BY collection, id').all();
  const staff = await env.DB.prepare('SELECT id,name,role,active,created_at,updated_at FROM crm_staff ORDER BY id').all();
  const queue = await env.DB.prepare('SELECT * FROM crm_sync_queue ORDER BY created_at').all();
  const links = await env.DB.prepare('SELECT contact_id,lead_id,linked_at FROM crm_hs_links').all();
  const portalLinks = await env.DB.prepare('SELECT lead_id,family_id,snapshot,checked_at,updated_at,updated_by FROM crm_portal_links ORDER BY lead_id').all();
  const eumgilResults = await env.DB.prepare('SELECT * FROM crm_eumgil_results ORDER BY ref').all();
  const mungilBookings = await env.DB.prepare('SELECT * FROM crm_mungil_bookings ORDER BY ref').all();
  const partnerCodes = await env.DB.prepare('SELECT partner_id, COUNT(*) AS n FROM crm_partner_tokens WHERE revoked=0 GROUP BY partner_id').all();
  const now = Date.now();
  return json({
    ok: true, app: APP_NAME, now, docs: (rows.results || []).map(docView),
    staff: (staff.results || []).map(r => Object.assign(staffView(r), { createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) })),
    queue: (queue.results || []).map(row => queueView(row, true)), links: (links.results || []).map(r => ({ contactId: String(r.contact_id), leadId: String(r.lead_id), linkedAt: Number(r.linked_at) })),
    portalLinks: (portalLinks.results || []).map(r => ({ leadId: r.lead_id, familyId: r.family_id, snapshot: r.snapshot ? parseJson(r.snapshot) : null, checkedAt: r.checked_at, updatedAt: r.updated_at, updatedBy: r.updated_by })),
    eumgilResults: eumgilResults.results || [],
    mungilBookings: mungilBookings.results || [],
    partnerDevices: (partnerCodes.results || []).map(r => ({ partnerId: String(r.partner_id), devices: Number(r.n) }))
  }, 200, { 'Content-Disposition': 'attachment; filename="wb-crm-export-' + new Date(now).toISOString().slice(0, 10) + '.json"' });
}

/* ── 라우터 ──────────────────────────────────────────────────────────── */

function methodNotAllowed() { return fail('METHOD', '허용되지 않는 메서드입니다', 405); }
function adminOnly(auth) { return auth.role === 'admin' ? null : fail('FORBIDDEN', '원장만 할 수 있습니다', 403); }

export async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = String(request.method || 'GET').toUpperCase();
  try {
    if (path === '/api/health') return method === 'GET' ? health(env) : methodNotAllowed();
    if (path === '/api/setup') return method === 'POST' ? setup(env, await readJson(request)) : methodNotAllowed();
    if (path === '/api/login') return method === 'POST' ? login(env, await readJson(request)) : methodNotAllowed();
    if (path === '/api/link-exchange') return method === 'POST' ? linkExchange(env, await readJson(request)) : methodNotAllowed();
    if (path === '/api/integrations/eumgil/result') return method === 'POST' ? handleEumgilResult(request, env) : methodNotAllowed();
    if (path === '/api/integrations/mungil/booking') return method === 'POST' ? handleMungilBooking(request, env) : methodNotAllowed();

    // 파트너 포털 API — 파트너 토큰만 받고 직원 토큰과 섞이지 않는다(partner-api.mjs). 다른 /api/* 는 파트너 토큰으로 열리지 않는다.
    if (path === '/api/partner' || path.startsWith('/api/partner/')) return handlePartnerApi(request, env, ctx);

    const auth = await resolveAuth(request, env);
    if (!auth) return fail('AUTH', '로그인이 필요합니다', 401);

    if (path === '/api/eumgil/stats') return method === 'GET' ? await eumgilStats(env, url.searchParams.get('ym')) : methodNotAllowed();

    if (path === '/api/mcp-keys') {
      if (method !== 'POST') return methodNotAllowed();
      const denied = adminOnly(auth);
      if (denied) return denied;
      // CRM 최초 설정에는 기본 암호가 없고, 관리자 암호를 직접 정해야 한다.
      if (!(await adminRow(env))) return fail('AUTH', '로그인이 필요합니다', 401);
      return manageMcpKey(env.DB, await readJson(request), MCP_OWNER, MCP_PREFIX);
    }

    if (path.startsWith('/api/portal/')) return handlePortalApi(request, env, auth);

    if (path === '/api/partners') return method === 'POST' ? partnerOp(env, auth, await readJson(request)) : methodNotAllowed();

    if (path === '/api/me') return method === 'GET' ? json({ ok: true, role: auth.role, staffId: auth.staffId, name: auth.name }) : methodNotAllowed();
    if (path === '/api/logout') {
      if (method !== 'POST') return methodNotAllowed();
      await env.DB.prepare('UPDATE crm_tokens SET revoked=1 WHERE token_hash=?').bind(auth.tokenHash).run();
      return json({ ok: true });
    }
    if (path === '/api/password') return method === 'POST' ? changePassword(env, auth, await readJson(request)) : methodNotAllowed();
    if (path === '/api/staff') {
      if (method === 'GET') return listStaff(env);
      if (method === 'POST') return staffOp(env, auth, await readJson(request));
      return methodNotAllowed();
    }
    if (path === '/api/docs') {
      if (method === 'GET') return readDocs(env, url);
      if (method === 'POST') return writeDocs(env, auth, await readJson(request));
      return methodNotAllowed();
    }
    if (path === '/api/export') {
      if (method !== 'GET') return methodNotAllowed();
      return adminOnly(auth) || exportAll(env);
    }
    if (path === '/api/hubspot/queue') {
      if (method === 'GET') return listQueue(env, auth, url);
      if (method === 'POST') return queueOp(env, auth, await readJson(request));
      return methodNotAllowed();
    }
    if (path.startsWith('/api/hubspot/')) {
      const denied = adminOnly(auth);
      if (denied) return denied;
      if (path === '/api/hubspot/sync') return method === 'POST' ? configureHubspotSync(env, await readJson(request)) : methodNotAllowed();
      if (path === '/api/hubspot/status') return method === 'GET' ? hubspotStatus(env) : methodNotAllowed();
      if (path === '/api/hubspot/pipelines') return method === 'GET' ? hubspotPipelines(env) : methodNotAllowed();
      if (path === '/api/hubspot/properties') return method === 'GET' || method === 'POST' ? hubspotProperties(env, method) : methodNotAllowed();
      if (path === '/api/hubspot/pull') return method === 'POST' ? pullContacts(env, await readJson(request)) : methodNotAllowed();
      if (path === '/api/hubspot/push') {
        if (method !== 'POST') return methodNotAllowed();
        const body = await readJson(request);
        const r = await flushQueue(env, body && body.limit);
        return r.ok ? json(r) : fail(r.code, r.error, r.code === 'HUBSPOT_NO_TOKEN' ? 409 : 502, r);
      }
    }
    return fail('NOT_FOUND', '없는 API 경로입니다', 404);
  } catch (error) {
    return fail('SERVER', String(error && error.message || error), 500);
  }
}
