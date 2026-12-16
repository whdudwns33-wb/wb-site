// node crm/crm-api.test.mjs — crm-api.mjs 를 node:sqlite 대역 위에서 직접 호출한다(desk/worker.test.mjs 와 같은 방식).
// HubSpot 은 env.HUBSPOT_FETCH 에 가짜 fetch 를 넣어 흉내 낸다 — 망을 타지 않고 토큰은 'pat-test' 자리표시.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { handleApi, flushQueue, runHubspotSync } from './crm-api.mjs';
import worker from './worker.mjs';
import { portalSummary, claimHubspot, releaseHubspot } from './portal-api.mjs';
import { sha256Hex } from './crm-shared.mjs';
import { hashKey, makeKey } from '../shared/read-mcp.mjs';

const migrationDir = new URL('./migrations/', import.meta.url);
const migration = fs.readdirSync(migrationDir).filter(n => n.endsWith('.sql')).sort().map(n => fs.readFileSync(new URL(n, migrationDir), 'utf8')).join('\n');
const BASE = 'https://crm.test';
const PASSWORD = 'crm-password-1';

class Statement {
  constructor(database, sql) { this.database = database; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  async first() { return this.database.prepare(this.sql).get(...this.args) || null; }
  async all() { return { results: this.database.prepare(this.sql).all(...this.args) }; }
  async run() { return this.runSync(); }
  runSync() { const r = this.database.prepare(this.sql).run(...this.args); return { meta: { changes: Number(r.changes || 0) } }; }
}
class TestD1 {
  constructor() { this.database = new DatabaseSync(':memory:'); this.database.exec(migration); this.database.exec(migration); }
  prepare(sql) { this.queries = (this.queries || 0) + 1; return new Statement(this.database, sql); }
  async batch(statements) {
    this.database.exec('BEGIN IMMEDIATE');
    try { const r = statements.map(s => s.runSync()); this.database.exec('COMMIT'); return r; }
    catch (e) { this.database.exec('ROLLBACK'); throw e; }
  }
}

/** HubSpot 가짜 — 경로별 응답. calls 에 요청이 쌓인다. */
function fakeHubspot(overrides) {
  const calls = [];
  const state = { nextId: 1000 };
  const routes = Object.assign({
    'GET /account-info/v3/details': () => ({ portalId: 245, uiDomain: 'app-na2.hubspot.com', timeZone: 'Asia/Seoul' }),
    'GET /crm/v3/pipelines/deals': () => ({ results: [
      { id: 'default', label: '검사 여정', displayOrder: 0, stages: [
        { id: 'appointmentscheduled', label: '신규문의', displayOrder: 0 }, { id: 'qualifiedtobuy', label: '연락완료', displayOrder: 1 },
        { id: 'presentationscheduled', label: '예약확정', displayOrder: 2 }, { id: 'decisionmakerboughtin', label: '검사완료', displayOrder: 3 },
        { id: 'contractsent', label: '해석완료', displayOrder: 4 }, { id: 'closedwon', label: '성사된 거래', displayOrder: 5 },
        { id: '3551668965', label: '업셀제안', displayOrder: 6 }, { id: 'closedlost', label: '성사되지 않은 거래', displayOrder: 7 }] },
      { id: '2206970568', label: '학원 등록', displayOrder: 1, stages: [
        { id: 'a0', label: '문의', displayOrder: 0 }, { id: 'a1', label: '레벨테스트·체험', displayOrder: 1 }, { id: 'a2', label: '등록 결정 대기', displayOrder: 2 },
        { id: 'a6', label: '등록(성사)', displayOrder: 3 }, { id: 'a7', label: '미등록', displayOrder: 4 }] }
    ] }),
    'GET /crm/v3/properties/contacts': () => ({ results: ['wb_source_channel', 'wb_academy_status', 'wb_credit_balance', 'wb_referrer_contact_id', 'wb_retest_due_date', 'wb_risk_signals'].map(n => ({ name: n })) }),
    'POST /crm/v3/properties/contacts': c => ({ name: c.body.name }),
    'POST /crm/v3/objects/contacts/search': () => ({ total: 0, results: [] }),
    'GET /crm/v3/objects/contacts': (c, u) => routes['POST /crm/v3/objects/contacts/search']({ ...c, body: { limit: Number(u.searchParams.get('limit')) || 25, after: u.searchParams.get('after') || '', filterGroups: [{ filters: [{ propertyName: 'hs_object_id', operator: 'HAS_PROPERTY' }] }] } }, u),
    'POST /crm/v3/objects/contacts': c => ({ id: String(++state.nextId), properties: c.body.properties }),
    'PATCH /crm/v3/objects/contacts/*': c => ({ id: c.path.split('/').pop(), properties: c.body.properties }),
    'POST /crm/v3/objects/deals': c => ({ id: 'd' + (++state.nextId), properties: c.body.properties }),
    'PATCH /crm/v3/objects/deals/*': c => ({ id: c.path.split('/').pop(), properties: c.body.properties }),
    'POST /crm/v3/objects/notes': () => ({ id: 'n' + (++state.nextId) }),
    'POST /crm/v4/associations/contacts/deals/batch/read': () => ({ results: [] }),
    'POST /crm/v3/objects/deals/batch/read': () => ({ results: [] })
  }, overrides || {});
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization };
    calls.push(call);
    const exact = routes[init.method + ' ' + u.pathname];
    const wild = Object.keys(routes).find(k => k.endsWith('/*') && (init.method + ' ' + u.pathname).startsWith(k.slice(0, -1)));
    const handler = exact || (wild ? routes[wild] : null);
    if (!handler) return new Response(JSON.stringify({ message: 'no route ' + init.method + ' ' + u.pathname }), { status: 404 });
    const out = await handler(call, u);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl, calls, routes, state };
}

function envFor(hs) {
  const env = { DB: new TestD1() };
  if (hs) { env.HUBSPOT_ACCESS_TOKEN = 'pat-test'; env.HUBSPOT_FETCH = hs.fetchImpl; }
  return env;
}
async function call(env, method, path, options = {}) {
  const headers = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.token) headers.authorization = 'Bearer ' + options.token;
  const response = await handleApi(new Request(BASE + path, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }), env, {});
  return { status: response.status, headers: response.headers, body: await response.json() };
}
async function setupAdmin(env) {
  const r = await call(env, 'POST', '/api/setup', { body: { password: PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.token;
}
async function makeStaff(env, adminToken, name) {
  const created = await call(env, 'POST', '/api/staff', { token: adminToken, body: { op: 'create', name } });
  const link = await call(env, 'POST', '/api/staff', { token: adminToken, body: { op: 'link', staffId: created.body.staff.id } });
  const ex = await call(env, 'POST', '/api/link-exchange', { body: { code: link.body.code } });
  assert.equal(ex.status, 200, JSON.stringify(ex.body));
  return { id: created.body.staff.id, token: ex.body.token };
}
async function putDoc(env, token, c, id, data, extra = {}) {
  return call(env, 'POST', '/api/docs', { token, body: { changes: [Object.assign({ c, id, data }, extra)] } });
}
function lead(overrides) {
  return Object.assign({ name: '보호자A', relation: '모', phone: '010-0000-0000', channel: '맘카페', child: { name: '아이', grade: '초3' }, pipeline: 'inspection', stage: 'inquiry', source: '맘카페 보고 연락', memo: '' }, overrides || {});
}
async function queue(env, token, q) { return (await call(env, 'GET', '/api/hubspot/queue' + (q || ''), { token })).body; }
async function saveMapping(env, token, hs) {
  const p = await call(env, 'GET', '/api/hubspot/pipelines', { token });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const r = await putDoc(env, token, 'settings', 'main', { orgName: 'WB', hubspot: { enabled: true, autoApproveQuick: false, map: p.body.suggested } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return p.body.suggested;
}

async function approveQueue(env, admin, ids) {
  const { items } = await queue(env, admin, '?status=pending');
  const viewed = items.filter(item => !ids || ids.includes(item.id));
  return call(env, 'POST', '/api/hubspot/queue', { token: admin, body: {
    op: ids ? 'approve' : 'approveAll', items: viewed.map(({ id, version }) => ({ id, version }))
  } });
}
const MUNGIL_PATH = '/api/integrations/mungil/booking';
function booking(overrides = {}) {
  return { ref: 'mungil-1', version: 1, status: 'booked', childName: '가상학생', grade: '초3', dob: '2017-04-15', guardianName: '가상보호자',
    phone: '010-0000-0001', test: 'wechsler', bookedAt: '2026-12-05T14:30', deposit: { amount: 0 }, refund: null,
    channel: 'naver_booking', platformRef: 'synthetic', ...overrides };
}
async function mungilKey(env, { expiresIn = 60_000, scope = 'write', owner = 'mungil', revoked = null } = {}) {
  const key = makeKey('mgl_'), now = Date.now();
  await env.DB.prepare('INSERT INTO wb_mcp_keys (id,owner,token_hash,name,scope,created_at,expires_at,revoked_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(crypto.randomUUID(), owner, await hashKey(key), '합성 시험', scope, now - 120_000, now + expiresIn, revoked).run();
  return key;
}
function intake(env, token, body = booking()) {
  return call(env, 'POST', MUNGIL_PATH, { token, body });
}
async function bookingDocs(env, token, collection) {
  return (await call(env, 'GET', '/api/docs', { token })).body.docs.filter(d => d.c === collection && !d.deleted);
}

test('문길 예약 — 전용 쓰기 키만 허용하고 다른 API·만료·폐기 키를 격리한다', async () => {
  const env = envFor(), admin = await setupAdmin(env);
  const tokens = [undefined, admin, makeKey('mgl_'), await mungilKey(env, { scope: 'read' }),
    await mungilKey(env, { owner: 'admin' }), await mungilKey(env, { expiresIn: -1 }), await mungilKey(env, { revoked: Date.now() })];
  for (const token of tokens) assert.equal((await intake(env, token)).status, 401);
  const key = await mungilKey(env);
  assert.equal((await call(env, 'GET', '/api/docs', { token: key })).status, 401);
  assert.equal((await call(env, 'GET', MUNGIL_PATH, { token: key })).status, 405);
  const invalid = await intake(env, key, []);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, '예약 JSON 객체 한 건이 필요합니다');
  assert.equal((await intake(env, key, booking({ bookedAt: '2026-02-30T14:30' }))).status, 400);
  assert.equal((await intake(env, key)).status, 200);
});

test('문길 예약 — 실제 바이트 상한, 선언된 길이 상한, 단일 JSON 객체만 받는다', async () => {
  const env = envFor(), key = await mungilKey(env);
  const request = (body, headers = {}, duplex) => worker.fetch(new Request(BASE + MUNGIL_PATH, {
    method: 'POST', body, duplex, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...headers }
  }), env, {});
  const large = new TextEncoder().encode(JSON.stringify(booking({ extra: '한'.repeat(3000) })));
  const stream = new ReadableStream({ start(c) { c.enqueue(large.slice(0, 1024)); c.enqueue(large.slice(1024)); c.close(); } });
  assert.equal((await request(stream, {}, 'half')).status, 413);
  assert.equal((await request('{}', { 'Content-Length': '8193' })).status, 413);
  assert.equal((await request('{}{}')).status, 400);
  assert.equal((await request('{}', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal(env.DB.database.prepare('SELECT COUNT(*) AS n FROM crm_mungil_bookings').get().n, 0);
});

test('문길 예약 — 동시 재전송, 예약 변경, 취소 멱등과 재예약', async () => {
  const env = envFor(), admin = await setupAdmin(env), key = await mungilKey(env);
  const results = await Promise.all([intake(env, key), intake(env, key)]);
  assert.ok(results.every(result => result.status === 200));
  const first = results.find(result => !result.body.stale);
  assert.deepEqual(results.find(result => result.body.stale).body, { ok: true, stale: true });
  const { leadId } = first.body;
  assert.deepEqual(first.body, { ok: true, leadId, merged: false });
  const [initial] = await bookingDocs(env, admin, 'leads');
  assert.equal(initial.data.stage, 'booked');
  assert.deepEqual(initial.data.interests, ['검사']);
  assert.deepEqual(initial.data.child, { name: '가상학생', grade: '초3', birth: '2017-04-15', school: '' });
  assert.equal(initial.data.channel, '기타');
  assert.deepEqual(initial.data.mungil, { channel: 'naver_booking', bookedAt: '2026-12-05T14:30', test: 'wechsler', status: 'booked' });
  assert.deepEqual(initial.data.inspection, { type: '웩슬러', date: '2026-12-05' });
  assert.equal(Object.hasOwn(initial.data, 'platformRef'), false);
  const update = booking({ version: 2, bookedAt: '2026-12-06T15:00', channel: 'synthetic_unknown' });
  assert.deepEqual((await intake(env, key, update)).body, first.body);
  const [updated] = await bookingDocs(env, admin, 'leads');
  assert.equal(updated.data.inspection.date, '2026-12-06');
  assert.equal(updated.data.mungil.channel, 'synthetic_unknown');
  assert.equal(updated.data.channel, '기타');
  const cancellation = { ref: update.ref, status: 'cancelled', version: 3 };
  assert.deepEqual((await intake(env, key, cancellation)).body, first.body);
  assert.deepEqual((await intake(env, key, cancellation)).body, { ok: true, stale: true });
  const [cancelled] = await bookingDocs(env, admin, 'leads');
  assert.equal(cancelled.id, leadId);
  assert.equal(cancelled.data.stage, 'lost');
  assert.equal(cancelled.data.mungil.status, 'cancelled');
  assert.equal(cancelled.data.outcome.note, '문길 예약 취소');
  assert.deepEqual((await bookingDocs(env, admin, 'activities')).map(d => d.data.text), ['문길에서 넘어옴', '문길 예약 취소']);
  assert.deepEqual((await intake(env, key, booking({ ref: 'mungil-2', status: 'cancelled' }))).body, { ok: true, leadId: null, merged: false });
  assert.deepEqual((await intake(env, key, { ...update, version: 4 })).body, first.body);
  assert.equal((await bookingDocs(env, admin, 'leads'))[0].data.stage, 'booked');
  assert.equal((await queue(env, admin)).items.length, 0);
  const exported = await call(env, 'GET', '/api/export', { token: admin });
  assert.equal(exported.body.mungilBookings.length, 2);
  assert.equal(exported.body.mungilBookings[0].lead_id, leadId);
  assert.equal(exported.body.mungilBookings[0].version, 4);
  assert.equal(exported.body.mungilBookings[1].lead_id, null);
});

test('문길 예약 — 같은 전화의 진행 고객에 붙이고 센터앱 연결과 기존 큐를 보존한다', async () => {
  const env = envFor(), admin = await setupAdmin(env), key = await mungilKey(env);
  await putDoc(env, admin, 'leads', 'closed', lead({ phone: '01000000001', stage: 'won' }));
  await putDoc(env, admin, 'leads', 'existing', lead({ phone: '010 0000 0001', child: { name: '가상학생' }, memo: '기존 업무 메모' }));
  const linked = await call(env, 'POST', '/api/portal/link', { token: admin, body: { leadId: 'existing', familyId: '101', expectedUpdatedAt: 0 } });
  assert.equal(linked.status, 200);
  const before = await queue(env, admin);
  const r = await intake(env, key, booking({ phone: '(010) 0000-0001', channel: 'referral' }));
  assert.deepEqual(r.body, { ok: true, leadId: 'existing', merged: true });
  assert.deepEqual((await intake(env, key, booking({ phone: '01000000001', channel: 'referral' }))).body, { ok: true, stale: true });
  const docs = await bookingDocs(env, admin, 'leads');
  assert.equal(docs.length, 2);
  const existing = docs.find(d => d.id === 'existing');
  assert.equal(existing.data.stage, 'booked');
  assert.equal(existing.data.channel, '지인추천');
  assert.equal(existing.data.memo, '기존 업무 메모');
  assert.deepEqual((await queue(env, admin)).items.map(i => [i.id, i.status]), before.items.map(i => [i.id, i.status]));
  const rejected = await approveQueue(env, admin, [before.items.find(q => q.leadId === 'existing').id]);
  assert.equal(rejected.body.code, 'PORTAL_LINKED');

  const [a, b] = await Promise.all([
    intake(env, key, booking({ ref: 'mungil-2', phone: '010-0000-0002' })),
    intake(env, key, booking({ ref: 'mungil-3', phone: '010-0000-0002' }))
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(a.body.leadId, b.body.leadId);
  assert.deepEqual([a.body.merged, b.body.merged].sort(), [false, true]);

  const noPhone = booking({ ref: 'mungil-4', phone: '' });
  const withoutPhone = await intake(env, key, noPhone);
  assert.equal(withoutPhone.status, 200);
  assert.equal(withoutPhone.body.merged, false);
  assert.deepEqual((await intake(env, key, noPhone)).body, { ok: true, stale: true });
  assert.equal((await bookingDocs(env, admin, 'leads')).find(d => d.id === withoutPhone.body.leadId).data.phone, '');
});

test('문길 예약 — 직원 단계 잠금, 이후 단계 편집, 원본 메타데이터 보호', async () => {
  const env = envFor(), admin = await setupAdmin(env), staff = await makeStaff(env, admin, '가상직원'), key = await mungilKey(env);
  const { body: { leadId } } = await intake(env, key);
  const [before] = await bookingDocs(env, admin, 'leads');
  const edit = (stage, patch = {}) => putDoc(env, staff.token, 'leads', leadId, { ...before.data, ...patch, stage });
  assert.equal((await edit('inquiry', { mungil: null })).body.code, 'MUNGIL_STAGE_LOCKED');
  assert.equal((await edit('contacted')).status, 409);
  assert.equal((await edit('tested', { mungil: { channel: 'forged' } })).status, 200);
  assert.equal((await edit('booked')).status, 409);
  assert.equal((await intake(env, key, booking({ version: 2, bookedAt: '2026-12-05T15:00' }))).status, 200);
  const [after] = await bookingDocs(env, admin, 'leads');
  assert.equal(after.data.stage, 'tested');
  assert.equal(after.data.mungil.channel, before.data.mungil.channel);
  assert.equal(after.data.mungil.bookedAt, '2026-12-05T15:00');
  const forged = await putDoc(env, staff.token, 'leads', 'unrelated', lead({ mungil: before.data.mungil }));
  assert.equal(forged.status, 200);
  assert.equal((await bookingDocs(env, admin, 'leads')).find(d => d.id === 'unrelated').data.mungil, undefined);
  assert.equal((await edit('trial', { pipeline: 'academy' })).status, 200);
  assert.equal((await intake(env, key, { ref: 'mungil-1', status: 'cancelled', version: 3 })).status, 200);
  const converted = (await bookingDocs(env, admin, 'leads')).find(d => d.id === leadId);
  assert.equal(converted.data.stage, 'trial');
  assert.equal(converted.data.mungil.status, 'cancelled');
});

test('문길 검수 1 — 같은 전화의 형제와 생년월일이 다른 동명이인에게 자동 연결하지 않는다', async () => {
  const env = envFor(), admin = await setupAdmin(env), key = await mungilKey(env);
  const child = { name: '가상 학생', birth: '2017-04-15', grade: '초2', school: '가상학교' };
  const phone = '010-0000-0001';
  await putDoc(env, admin, 'leads', 'same-child', lead({ phone, child }));
  await putDoc(env, admin, 'leads', 'sibling', lead({ phone, child: { name: '가상형제' } }));
  await putDoc(env, admin, 'leads', 'same-name', lead({ phone, child: { ...child, birth: '2018-04-15' } }));
  assert.equal((await call(env, 'POST', '/api/portal/link', { token: admin, body: {
    leadId: 'sibling', familyId: '101', expectedUpdatedAt: 0
  } })).status, 200);
  assert.deepEqual((await intake(env, key)).body, { ok: true, leadId: 'same-child', merged: true });
  const newBooking = await intake(env, key, booking({ ref: 'mungil-2', dob: '2019-04-15' }));
  assert.equal(newBooking.body.merged, false);
  assert.deepEqual(newBooking.body.possibleDuplicates.sort(), ['same-child', 'same-name', 'sibling']);
  const docs = await bookingDocs(env, admin, 'leads');
  assert.deepEqual(docs.find(d => d.id === 'same-child').data.child, child);
  assert.equal(docs.find(d => d.id === 'sibling').data.child.name, '가상형제');
  assert.equal(docs.find(d => d.id === 'same-name').data.child.birth, '2018-04-15');
  assert.ok((await bookingDocs(env, admin, 'activities')).some(d =>
    d.data.leadId === newBooking.body.leadId && d.data.text.includes('같은 전화 리드 있음: #')));
});

test('문길 검수 1 — 한 예약을 취소하면 다른 예약을 남기고 모두 취소된 뒤에만 미성사 처리한다', async () => {
  const env = envFor(), admin = await setupAdmin(env), key = await mungilKey(env);
  const a = await intake(env, key);
  const b = await intake(env, key, booking({ ref: 'mungil-2', bookedAt: '2026-12-07T13:00', test: 'attention' }));
  assert.equal(a.body.leadId, b.body.leadId);
  const cancel = ref => intake(env, key, { ref, status: 'cancelled', version: 2 });
  assert.equal((await cancel('mungil-2')).status, 200);
  const [remaining] = await bookingDocs(env, admin, 'leads');
  assert.equal(remaining.data.stage, 'booked');
  assert.equal(remaining.data.mungil.status, 'booked');
  assert.equal(remaining.data.inspection.date, '2026-12-05');
  assert.equal((await cancel('mungil-1')).status, 200);
  assert.equal((await bookingDocs(env, admin, 'leads'))[0].data.stage, 'lost');
});

test('문길 검수 2 — 낮거나 같은 버전과 취소 뒤 도착한 예약을 무시한다', async () => {
  const env = envFor(), admin = await setupAdmin(env), key = await mungilKey(env);
  assert.equal((await intake(env, key)).status, 200);
  assert.equal((await intake(env, key, booking({ version: 2, bookedAt: '2026-12-06T15:00', test: 'attention' }))).status, 200);
  assert.deepEqual((await intake(env, key)).body, { ok: true, stale: true });
  assert.deepEqual((await intake(env, key, booking({ version: 2 }))).body, { ok: true, stale: true });
  assert.deepEqual((await bookingDocs(env, admin, 'leads'))[0].data.inspection, { type: '주의력', date: '2026-12-06' });
  assert.equal((await intake(env, key, { ref: 'mungil-2', version: 3, status: 'cancelled' })).body.leadId, null);
  assert.deepEqual((await intake(env, key, booking({ ref: 'mungil-2', version: 2 }))).body, { ok: true, stale: true });
  assert.equal((await bookingDocs(env, admin, 'leads')).length, 1);
  assert.equal((await intake(env, key, booking({ ref: 'mungil-2', version: 4 }))).status, 200);
  for (const version of [undefined, 0, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await intake(env, key, booking({ ref: 'mungil-3', version }))).status, 400);
  }
});

test('문길 검수 3 — 바뀐 고객의 승인 큐는 재검토까지 전송하지 않는다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env), key = await mungilKey(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'review-mungil', lead({ phone: booking().phone, child: { name: '가상학생' } }));
  const approve = () => approveQueue(env, admin);
  assert.equal((await approve()).body.changed, 2);
  assert.equal((await intake(env, key)).body.leadId, 'review-mungil');
  assert.equal((await flushQueue(env, 5)).done, 0);
  assert.equal(hs.calls.filter(c => c.method === 'POST' && c.path === '/crm/v3/objects/contacts').length, 0);
  const reviewed = (await queue(env, admin)).items;
  assert.equal(reviewed.length, 2);
  assert.ok(reviewed.every(i => i.status === 'pending' && i.error.includes('다시 검토')));
  assert.equal(reviewed.find(i => i.kind === 'deal').payload.stage, 'booked');
  assert.equal((await approve()).body.changed, 2);
  assert.equal((await flushQueue(env, 5)).done, 2);
  assert.equal(hs.calls.find(c => c.path === '/crm/v3/objects/contacts' && c.method === 'POST').body.properties.firstname, '가상보호자');
});

test('문길 검수 3 — 연락처를 만들 때도 승인 당시의 값을 쓴다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'snapshot', lead());
  const deal = (await queue(env, admin)).items.find(i => i.kind === 'deal');
  await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'reject', ids: [(await queue(env, admin)).items.find(i => i.kind === 'contact').id] } });
  await approveQueue(env, admin, [deal.id]);
  env.DB.database.prepare("UPDATE crm_documents SET data=json_set(data,'$.name','승인 이후 보호자') WHERE collection='leads' AND id='snapshot'").run();
  assert.equal((await flushQueue(env, 5)).done, 1);
  assert.equal(hs.calls.find(c => c.path === '/crm/v3/objects/contacts' && c.method === 'POST').body.properties.firstname, '보호자A');
});

test('HubSpot 기존 승인 큐에 스냅숏이 없으면 쓰기 없이 다시 검토로 돌아간다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'before-snapshot', lead());
  await approveQueue(env, admin);
  env.DB.database.exec("DROP TRIGGER crm_hs_approval_on_update; UPDATE crm_sync_queue SET payload=json_remove(payload,'$._approval')");
  const sent = await flushQueue(env, 5);
  assert.deepEqual([sent.done, sent.failed, sent.counts.pending], [0, 0, 2]);
  assert.ok((await queue(env, admin)).items.every(i => i.error.includes('다시 검토')));
  assert.equal(hs.calls.filter(c => c.path === '/crm/v3/objects/contacts' && c.method === 'POST').length, 0);
});

test('HubSpot 자동 승인 노트도 승인 당시의 작성자 표시를 보낸다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  const map = await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'settings', 'main', { hubspot: { enabled: true, autoApproveQuick: true, map } });
  const staff = await makeStaff(env, admin, '가상직원');
  await putDoc(env, staff.token, 'leads', 'note-snapshot', lead());
  await putDoc(env, staff.token, 'activities', 'snap-note', { leadId: 'note-snapshot', type: 'note', text: '가상 기록' });
  assert.equal((await call(env, 'POST', '/api/staff', { token: admin,
    body: { op: 'rename', staffId: staff.id, name: '변경한 직원' } })).status, 200);
  assert.equal((await flushQueue(env, 5)).done, 3);
  const note = hs.calls.find(c => c.path === '/crm/v3/objects/notes');
  assert.match(note.body.properties.hs_note_body, /가상직원/);
});

test('문길 검수 4 — 가져오기는 예약 정보를 보존하고 검사완료부터 갱신한다', async () => {
  let stage = 'appointmentscheduled';
  const contact = { id: '801', properties: { firstname: '가상보호자', phone: booking().phone, wb_child_name: '가상학생',
    wb_inspection_date: '2026-12-01', wb_inspection_type: '복합' } };
  const hs = fakeHubspot({
    'POST /crm/v3/objects/contacts/search': () => ({ results: [contact] }),
    'POST /crm/v4/associations/contacts/deals/batch/read': () => ({ results: [{ from: { id: '801' }, to: [{ toObjectId: 901 }] }] }),
    'POST /crm/v3/objects/deals/batch/read': () => ({ results: [{ id: '901', properties: { pipeline: 'default', dealstage: stage } }] })
  });
  const env = envFor(hs), admin = await setupAdmin(env), key = await mungilKey(env);
  await saveMapping(env, admin, hs);
  const pull = () => call(env, 'POST', '/api/hubspot/pull', { token: admin, body: { full: true } });
  assert.equal((await pull()).body.created, 1);
  assert.equal((await intake(env, key)).body.leadId, 'hs_801');
  assert.equal((await pull()).status, 200);
  let [local] = await bookingDocs(env, admin, 'leads');
  assert.equal(local.data.stage, 'booked');
  assert.deepEqual(local.data.inspection, { type: '웩슬러', date: '2026-12-05' });
  stage = 'decisionmakerboughtin';
  assert.equal((await pull()).status, 200);
  [local] = await bookingDocs(env, admin, 'leads');
  assert.equal(local.data.stage, 'tested');
  assert.deepEqual(local.data.inspection, { type: '웩슬러', date: '2026-12-05' });
});

function portalFixture(familyId = '101') {
  return { schemaVersion: 1, familyId, hubspot: { contactId: '501', appointments: [{ appointmentId: '301', dealId: '701' }, { appointmentId: '302', dealId: null }] },
    membership: { friend: 'active', supporter: 'available' }, app: { installation: 'verified', launchObserved: true },
    benefits: { parentAccess: 'active', brainAppsEligible: true }, cs: { pendingCount: 2, nextContactDate: '2026-10-14' }, brunch: { attendedCount: 1 } };
}
function portalRemote(data) { return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } }); }

test('센터앱 연결 — 관리자만 명시 ID 연결, 원본/버전/중복 보호, 직원 읽기, 형제 분리', async () => {
  const env = envFor(), admin = await setupAdmin(env), staff = await makeStaff(env, admin, '직원');
  await putDoc(env, admin, 'leads', 'p1', lead());
  await putDoc(env, admin, 'leads', 'p2', lead());
  const body = { leadId: 'p1', familyId: '101', expectedUpdatedAt: 0 };
  const link = (token, value = body) => call(env, 'POST', '/api/portal/link', { token, body: value });
  assert.equal((await link()).status, 401);
  assert.equal((await link(staff.token)).status, 403);
  for (const familyId of [101, '0', '01', '../1', '1?x', '9223372036854775808', '', '1e2']) {
    assert.equal((await link(admin, { ...body, familyId })).status, 400);
  }
  assert.equal((await link(admin, { ...body, expectedUpdatedAt: '0' })).status, 400);
  assert.equal((await link(admin, { ...body, leadId: 'missing' })).status, 404);
  const saved = await link(admin);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.configured, false);
  assert.deepEqual([saved.body.link.familyId, saved.body.link.checkedAt, saved.body.link.snapshot], ['101', 0, null]);
  assert.equal(saved.body.link.sourceUrl, 'https://portal.wbcowork.com/admin/family/101');
  assert.equal((await call(env, 'GET', '/api/portal/link?leadId=p1', { token: staff.token })).body.link.familyId, '101');
  assert.equal((await link(admin)).body.code, 'STALE');
  assert.equal((await link(admin, { ...body, leadId: 'p2' })).body.code, 'DUPLICATE');
  assert.equal((await link(admin, { ...body, leadId: 'p2', familyId: '102' })).status, 200, '같은 전화의 형제도 다른 고객번호');
  assert.equal((await call(env, 'POST', '/api/portal/refresh', { token: staff.token, body: { leadId: 'p1', expectedUpdatedAt: saved.body.link.updatedAt } })).body.code, 'PORTAL_NOT_CONFIGURED');
  const exported = await call(env, 'GET', '/api/export', { token: admin });
  assert.equal(exported.body.portalLinks.length, 2);
  await putDoc(env, admin, 'leads', 'p1', {}, { deleted: true });
  assert.equal((await call(env, 'GET', '/api/portal/link?leadId=p1', { token: admin })).status, 404);
});

test('센터앱 요약 — 읽기 키·고정 주소·리다이렉트 금지·화이트리스트, 실패와 경합은 이전 기록 보호', async () => {
  const env = envFor(), admin = await setupAdmin(env), staff = await makeStaff(env, admin, '직원');
  env.WB_SALESDESK_READ_KEY = 'test-read-only-placeholder';
  await putDoc(env, admin, 'leads', 'p1', lead());
  let result = await call(env, 'POST', '/api/portal/link', { token: admin, body: { leadId: 'p1', familyId: '101', expectedUpdatedAt: 0 } });
  let link = result.body.link;
  const refresh = () => call(env, 'POST', '/api/portal/refresh', { token: staff.token, body: { leadId: 'p1', expectedUpdatedAt: link.updatedAt, snapshot: { injected: true } } });
  env.PORTAL_FETCH = async (url, init) => {
    assert.equal(url, 'https://portal.wbcowork.com/api/integrations/salesdesk/families/101');
    assert.equal(init.headers.Authorization, 'Bearer test-read-only-placeholder');
    assert.equal(init.redirect, 'manual'); assert.ok(init.signal instanceof AbortSignal);
    return portalRemote({ ...portalFixture(), privateNote: 'must not store', hubspot: { ...portalFixture().hubspot, token: 'never expose' } });
  };
  result = await refresh();
  assert.equal(result.status, 200, JSON.stringify(result.body));
  link = result.body.link;
  assert.deepEqual(link.snapshot, portalFixture());
  assert.ok(link.checkedAt > 0 && link.updatedAt > 0);
  assert.ok(!JSON.stringify(result.body).includes(env.WB_SALESDESK_READ_KEY));
  const privateDiagnostic = 'test-read-only-placeholder https://private.invalid/customer-test';
  for (const status of [301, 302, 307]) {
    let calls = 0;
    env.PORTAL_FETCH = async (url, init) => {
      calls++;
      assert.equal(url, 'https://portal.wbcowork.com/api/integrations/salesdesk/families/101');
      assert.equal(init.redirect, 'manual', '리다이렉트 대상에 인증 헤더를 전달하지 않는다');
      return new Response(privateDiagnostic, { status, headers: { location: 'https://private.invalid/customer-test' } });
    };
    result = await refresh();
    assert.equal(calls, 1);
    assert.equal(result.status, 502);
    assert.deepEqual([result.body.code, result.body.phase, result.body.upstreamStatus], ['PORTAL_UNAVAILABLE', 'response', status]);
    assert.ok(!JSON.stringify(result.body).includes(env.WB_SALESDESK_READ_KEY));
    assert.ok(!JSON.stringify(result.body).includes('private.invalid'));
    assert.deepEqual((await call(env, 'GET', '/api/portal/link?leadId=p1', { token: admin })).body.link, link);
  }
  for (const [badFetch, code, phase, upstreamStatus] of [
    ...[401, 403, 404, 429, 500, 503].map(status => [async () => new Response(privateDiagnostic, { status }),
      status === 401 || status === 403 ? 'PORTAL_AUTH' : status === 404 ? 'PORTAL_NOT_FOUND' : status === 503 ? 'PORTAL_UPSTREAM_UNAVAILABLE' : 'PORTAL_UNAVAILABLE', 'response', status]),
    [async () => { throw Object.assign(new Error(privateDiagnostic), { code: 'PORTAL_AUTH', phase: privateDiagnostic, upstreamStatus: privateDiagnostic }); }, 'PORTAL_UNAVAILABLE', 'request'],
    [async () => { throw new DOMException(privateDiagnostic, 'TimeoutError'); }, 'PORTAL_TIMEOUT', 'request'],
    [async () => portalRemote(portalFixture('999')), 'PORTAL_FORMAT', 'schema', 200],
    [async () => new Response('<html>' + privateDiagnostic + '</html>'), 'PORTAL_FORMAT', 'content_type', 200],
    [async () => new Response(privateDiagnostic, { headers: { 'content-type': 'application/json' } }), 'PORTAL_FORMAT', 'json', 200],
    [async () => portalRemote({ ...portalFixture(), membership: { friend: 'made_up', supporter: 'available' } }), 'PORTAL_FORMAT', 'schema', 200],
    [async () => new Response('x'.repeat(262145), { headers: { 'content-type': 'application/json' } }), 'PORTAL_FORMAT', 'body', 200],
    [async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(privateDiagnostic)); } }), { headers: { 'content-type': 'application/json' } }), 'PORTAL_UNAVAILABLE', 'body', 200]
  ]) {
    env.PORTAL_FETCH = badFetch;
    result = await refresh();
    assert.equal(result.status, 502);
    assert.deepEqual([result.body.code, result.body.phase, result.body.upstreamStatus], [code, phase, upstreamStatus]);
    assert.deepEqual(Object.keys(result.body).sort(), ['ok', 'code', 'error', 'phase', ...(upstreamStatus === undefined ? [] : ['upstreamStatus'])].sort());
    assert.ok(!JSON.stringify(result.body).includes(env.WB_SALESDESK_READ_KEY));
    assert.ok(!JSON.stringify(result.body).includes('private.invalid'));
    assert.equal((await call(env, 'GET', '/api/me', { token: staff.token })).status, 200, '센터앱 인증 거절로 CRM에서 로그아웃하지 않는다');
    const persisted = (await call(env, 'GET', '/api/portal/link?leadId=p1', { token: admin })).body.link;
    assert.deepEqual(persisted, link);
  }
  env.PORTAL_FETCH = async () => {
    const remapped = await call(env, 'POST', '/api/portal/link', { token: admin, body: { leadId: 'p1', familyId: '102', expectedUpdatedAt: link.updatedAt } });
    assert.equal(remapped.status, 200);
    return portalRemote(portalFixture());
  };
  assert.equal((await refresh()).body.code, 'STALE');
  const remapped = (await call(env, 'GET', '/api/portal/link?leadId=p1', { token: admin })).body.link;
  assert.equal(remapped.familyId, '102'); assert.equal(remapped.snapshot, null); assert.equal(remapped.checkedAt, 0);
  assert.throws(() => portalSummary({ ...portalFixture(), cs: { pendingCount: -1, nextContactDate: null } }, '101'));
  assert.throws(() => portalSummary({ ...portalFixture(), hubspot: { contactId: '01', appointments: [] } }, '101'));
  assert.throws(() => portalSummary({ ...portalFixture(), hubspot: { contactId: null, appointments: [{ appointmentId: '1', dealId: null }, { appointmentId: '1', dealId: null }] } }, '101'));
});

test('센터앱 연결 고객의 HubSpot 신규 큐·기존 승인 큐·가져오기를 보류하고 수동 기록은 유지한다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'p1', lead());
  await approveQueue(env, admin);
  await call(env, 'POST', '/api/portal/link', { token: admin, body: { leadId: 'p1', familyId: '101', expectedUpdatedAt: 0 } });
  const updated = await putDoc(env, admin, 'leads', 'p1', lead({ stage: 'booked' }));
  assert.equal(updated.body.results[0].queued, 0);
  const note = await putDoc(env, admin, 'activities', 'note_portal', { leadId: 'p1', type: 'note', text: '후속 확인' });
  assert.equal(note.body.results[0].queued, 0);
  const pushed = await flushQueue(env, 20);
  assert.equal(pushed.done, 0); assert.equal(pushed.failed, 2);
  assert.ok(pushed.results.every(r => r.error.startsWith('PORTAL_LINKED')));
  assert.ok(!hs.calls.some(c => ['PATCH', 'POST'].includes(c.method) && /objects\/(contacts|deals|notes)/.test(c.path)));
  const q = await queue(env, admin);
  assert.equal((await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'retry', ids: q.items.map(i => i.id) } })).body.code, 'PORTAL_LINKED');
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 1, results: [{ id: '501', properties: { firstname: '다른이름', wb_crm_lead_id: 'p1', lastmodifieddate: '1791327600000' } }] });
  let pull = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: { full: true } });
  assert.equal(pull.body.portalSkipped, 1); assert.equal(pull.body.updated, 0); assert.equal(pull.body.retry, 0);
  const docs = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs;
  assert.equal(docs.find(d => d.c === 'leads' && d.id === 'p1').data.stage, 'booked');
  assert.equal(docs.find(d => d.c === 'activities' && d.id === 'note_portal').data.text, '후속 확인');
  const link = (await call(env, 'GET', '/api/portal/link?leadId=p1', { token: admin })).body.link;
  env.WB_SALESDESK_READ_KEY = 'test-read-only-placeholder'; env.PORTAL_FETCH = async () => portalRemote(portalFixture());
  await call(env, 'POST', '/api/portal/refresh', { token: admin, body: { leadId: 'p1', expectedUpdatedAt: link.updatedAt } });
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 1, results: [{ id: '501', properties: { firstname: '별도연락처', lastmodifieddate: '1791327600000' } }] });
  pull = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: { full: true } });
  assert.equal(pull.body.portalSkipped, 1); assert.equal(pull.body.created, 0, '센터 원본 연락처를 새 리드로 복제하지 않는다');
});

test('HubSpot 반영과 센터앱 연결 경합 — 진행 중 반영 보호와 만료 임대 복구', async () => {
  const env = envFor(), admin = await setupAdmin(env);
  await putDoc(env, admin, 'leads', 'p1', lead());
  const token = await claimHubspot(env, 'p1');
  assert.ok(token); assert.equal(await claimHubspot(env, 'p1'), null);
  const body = { leadId: 'p1', familyId: '101', expectedUpdatedAt: 0 };
  assert.equal((await call(env, 'POST', '/api/portal/link', { token: admin, body })).body.code, 'SYNC_BUSY');
  await releaseHubspot(env, 'p1', 'wrong');
  assert.equal(await claimHubspot(env, 'p1'), null);
  env.DB.database.prepare('UPDATE crm_hs_inflight SET expires_at=0').run();
  assert.ok(await claimHubspot(env, 'p1'));
  env.DB.database.prepare('UPDATE crm_hs_inflight SET expires_at=0').run();
  assert.equal((await call(env, 'POST', '/api/portal/link', { token: admin, body })).status, 200);
  assert.equal(await claimHubspot(env, 'p1'), null, '연결 뒤에는 새 외부 반영을 선점할 수 없다');
});

test('연결하지 않은 다른 리드도 확인된 센터앱 연락처·예약 딜을 덮거나 노트를 쓰지 않는다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'p1', lead());
  const linked = await call(env, 'POST', '/api/portal/link', { token: admin, body: { leadId: 'p1', familyId: '101', expectedUpdatedAt: 0 } });
  env.WB_SALESDESK_READ_KEY = 'test-read-only-placeholder'; env.PORTAL_FETCH = async () => portalRemote(portalFixture());
  await call(env, 'POST', '/api/portal/refresh', { token: admin, body: { leadId: 'p1', expectedUpdatedAt: linked.body.link.updatedAt } });
  for (const id of ['existing', 'found', 'deal_only']) {
    await putDoc(env, admin, 'leads', id, lead());
    if (id === 'existing') {
      env.DB.database.prepare("UPDATE crm_documents SET data=json_set(data,'$.hubspot.contactId','501') WHERE collection='leads' AND id=?").run(id);
      await putDoc(env, admin, 'activities', 'note_collision', { leadId: id, type: 'note', text: '기존 연락처 확인' });
    }
    if (id === 'found') hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 1, results: [{ id: '501', properties: {} }] });
    if (id === 'deal_only') env.DB.database.prepare("UPDATE crm_documents SET data=json_set(data,'$.hubspot.contactId','999','$.hubspot.deals.inspection.dealId','701') WHERE collection='leads' AND id=?").run(id);
    const rows = (await queue(env, admin, '?leadId=' + id)).items.filter(q => id !== 'deal_only' || q.kind === 'deal');
    await approveQueue(env, admin, rows.map(q => q.id));
    hs.calls.length = 0;
    const pushed = await flushQueue(env, 20);
    assert.equal(pushed.done, 0, id); assert.equal(pushed.failed, id === 'deal_only' ? 0 : 1, id); // 앞선 보류 줄 뒤의 쓰기도 멈춘다
    assert.ok(pushed.results.every(r => r.error.startsWith('PORTAL_LINKED')), id);
    assert.ok(!hs.calls.some(c => (c.method === 'PATCH' || c.method === 'POST') && /^\/crm\/v3\/objects\/(contacts|deals|notes)(\/[^/]+)?$/.test(c.path) && !c.path.endsWith('/search')), id);
  }
});

test('마이그레이션은 멱등이고 표·인덱스를 만든다 · 워커는 API 및 정확한 /mcp를 코드로 받는다', async () => {
  const db = new TestD1();
  const names = db.database.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'crm_%' OR name LIKE 'idx_crm%' ORDER BY name").all().map(r => r.name);
  for (const n of ['crm_admin', 'crm_staff', 'crm_codes', 'crm_tokens', 'crm_documents', 'crm_hs_links', 'crm_sync_queue', 'crm_kv', 'idx_crm_sync_queue_status']) assert.ok(names.includes(n), n);
  const env = { DB: db, ASSETS: { fetch: async () => new Response('asset', { status: 200 }) } };
  assert.equal(await (await worker.fetch(new Request(BASE + '/index.html'), env, {})).text(), 'asset');
  const mcp = await worker.fetch(new Request(BASE + '/mcp'), env, {});
  assert.equal(mcp.status, 405);
  const noKey = await worker.fetch(new Request(BASE + '/mcp', {method:'POST', body:'{}'}), env, {});
  assert.equal(noKey.status, 401);
  assert.match(noKey.headers.get('www-authenticate'), /^Bearer /);
  assert.equal(await (await worker.fetch(new Request(BASE + '/mcp/help'), env, {})).text(), 'asset');
  const api = await worker.fetch(new Request(BASE + '/api/health'), env, {});
  assert.equal((await api.json()).app, 'wb-crm');
  // 토큰이 없으면 크론은 아무것도 하지 않는다
  let waited = false;
  await worker.scheduled({}, env, { waitUntil: () => { waited = true; } });
  assert.equal(waited, false);
});

test('health → setup → login 실패·잠금, 직원 링크 교환은 1회, /api/me', async () => {
  const env = envFor();
  const h = await call(env, 'GET', '/api/health');
  assert.deepEqual([h.body.ok, h.body.setup, h.body.hubspot], [true, false, false]);
  assert.equal((await call(env, 'POST', '/api/setup', { body: { password: 'short' } })).status, 400);
  const admin = await setupAdmin(env);
  assert.equal((await call(env, 'POST', '/api/setup', { body: { password: PASSWORD } })).status, 409);
  assert.equal((await call(env, 'POST', '/api/login', { body: { password: 'wrong-password' } })).status, 401);
  for (let i = 0; i < 4; i++) await call(env, 'POST', '/api/login', { body: { password: 'wrong-password' } });
  assert.equal((await call(env, 'POST', '/api/login', { body: { password: PASSWORD } })).status, 429);
  const me = await call(env, 'GET', '/api/me', { token: admin });
  assert.deepEqual([me.body.role, me.body.staffId], ['admin', 'admin']);
  const wrongCur = await call(env, 'POST', '/api/password', { token: admin, body: { password: 'nope-nope-nope', newPassword: 'crm-password-2' } });
  assert.deepEqual([wrongCur.status, wrongCur.body.code], [403, 'LOGIN_FAILED'], '401 이면 클라이언트가 세션을 버린다');
  assert.equal((await call(env, 'GET', '/api/me', { token: admin })).status, 200, '토큰은 그대로다');
  const staff = await makeStaff(env, admin, '실장A');
  const me2 = await call(env, 'GET', '/api/me', { token: staff.token });
  assert.deepEqual([me2.body.role, me2.body.name], ['staff', '실장A']);
  assert.equal((await call(env, 'GET', '/api/docs')).status, 401);
  assert.equal((await call(env, 'POST', '/api/staff', { token: staff.token, body: { op: 'create', name: 'x' } })).status, 403);
});

test('리드 문서 — 검증·정규화, 전화는 전화 칸에만(PII), hubspot 필드는 서버 소유, 삭제는 원장만', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  const staff = await makeStaff(env, admin, '실장A');
  const ok = await putDoc(env, staff.token, 'leads', 'l1', lead({ phone: '01000000000', hubspot: { contactId: 'FAKE' } }));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const docs = (await call(env, 'GET', '/api/docs', { token: staff.token })).body.docs;
  const l1 = docs.find(d => d.c === 'leads' && d.id === 'l1');
  assert.deepEqual([l1.data.phone, l1.data.status, l1.data.owner, l1.data.hubspot], ['010-0000-0000', 'open', staff.id, {}]);
  assert.ok(docs.some(d => d.c === 'staff' && d.id === staff.id), '직원 명단이 문서로 함께 내려온다');
  const pii = await putDoc(env, staff.token, 'leads', 'l1', lead({ memo: '엄마 번호 010-1234-5678' }));
  assert.deepEqual([pii.status, pii.body.code], [400, 'PII']);
  assert.equal((await putDoc(env, staff.token, 'leads', 'l1', lead({ hubspot: { contactId: '1234561234567', deals: { inspection: { dealId: '9012341234567' } } } }))).status, 200, '서버 소유 hubspot 필드의 숫자열은 PII 검사 대상이 아니다');
  assert.equal((await putDoc(env, staff.token, 'leads', 'l1', lead({ name: '' }))).status, 200);
  assert.equal((await putDoc(env, staff.token, 'leads', 'l1', lead({ child: { name: ' ' } }))).body.error, '학생 이름을 입력해 주세요');
  assert.equal((await putDoc(env, staff.token, 'leads', 'l1', {}, { deleted: true })).status, 403);
  assert.equal((await putDoc(env, admin, 'leads', 'l1', {}, { deleted: true })).status, 200);
  assert.equal((await putDoc(env, admin, 'leads', 'bad id!', lead())).body.code, 'INVALID');
  assert.equal((await putDoc(env, admin, 'nope', 'x', {})).body.code, 'INVALID');
  // 낙관적 잠금
  await putDoc(env, admin, 'leads', 'l2', lead());
  const stale = await putDoc(env, admin, 'leads', 'l2', lead({ name: 'B' }), { expectedUpdatedAt: 1 });
  assert.deepEqual([stale.status, stale.body.code], [409, 'STALE']);
  assert.ok(stale.body.results[0].current.data.name === '보호자A');
});

test('단계가 바뀌면 stageAt 은 서버가 오늘로 찍고, 안 바뀌면 이전 값을 지킨다', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  await putDoc(env, admin, 'leads', 'l1', lead({ stageAt: '2026-01-01' }));
  let d = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(x => x.id === 'l1').data;
  assert.equal(d.stageAt, '2026-01-01', '새 리드는 클라이언트가 보낸 날짜(백필)를 받는다');
  await putDoc(env, admin, 'leads', 'l1', lead({ stageAt: '2025-01-01', memo: '메모만' }));
  d = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(x => x.id === 'l1').data;
  assert.equal(d.stageAt, '2026-01-01');
  await putDoc(env, admin, 'leads', 'l1', lead({ stage: 'booked', stageAt: '2025-01-01' }));
  d = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(x => x.id === 'l1').data;
  assert.match(d.stageAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.notEqual(d.stageAt, '2025-01-01');
});

test('직원·파트너 저장 — 학생 이름 필수, 보호자 이름 선택, 가져오기 예외는 요청으로 켤 수 없다', async () => {
  const env = envFor(), admin = await setupAdmin(env), staff = await makeStaff(env, admin, '가상직원');
  for (const child of [undefined, {}, { name: '' }, { name: ' \t ' }]) {
    const rejected = await putDoc(env, staff.token, 'leads', 'student-required', lead({ child, allowMissingChildName: true }), { allowMissingChildName: true });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, '학생 이름을 입력해 주세요');
  }
  assert.equal(await storedLead(env, 'student-required'), null);
  const saved = await putDoc(env, staff.token, 'leads', 'student-required', lead({ name: ' ', child: { name: ' 가상학생 ' } }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const before = await storedLead(env, 'student-required');
  assert.equal(JSON.parse(before.data).name, '');
  assert.equal(JSON.parse(before.data).child.name, '가상학생');
  assert.equal((await putDoc(env, admin, 'leads', 'student-required', lead({ child: {} }), { expectedUpdatedAt: before.updated_at })).status, 400);
  assert.deepEqual(await storedLead(env, 'student-required'), before, '거절된 편집은 기존 문서·버전을 보존');

  const partner = await makePartner(env, admin, '가상파트너');
  for (const childName of ['', ' \t ']) {
    const rejected = await call(env, 'POST', '/api/partner/referrals', { token: partner.token, body: { name: '보호자', childName, consent: true, allowMissingChildName: true } });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, '학생 이름을 입력해 주세요');
  }
  const referred = await call(env, 'POST', '/api/partner/referrals', { token: partner.token, body: { childName: '가상학생B', consent: true } });
  assert.equal(referred.status, 200, JSON.stringify(referred.body));
  assert.equal(referred.body.referral.name, '');
  assert.equal(referred.body.referral.childName, '가상학생B');
});

test('기록·크레딧은 append-only, 크레딧·설정은 원장만, 설정은 정규화된다', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  const staff = await makeStaff(env, admin, '실장A');
  await putDoc(env, staff.token, 'leads', 'l1', lead());
  const a = await putDoc(env, staff.token, 'activities', 'a1', { leadId: 'l1', type: 'consult', text: '상담 메모', result: 'reached' });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal((await putDoc(env, staff.token, 'activities', 'a1', { leadId: 'l1', type: 'consult', text: '고침' })).body.code, 'APPEND_ONLY');
  assert.equal((await putDoc(env, staff.token, 'activities', 'a2', { leadId: 'l1', type: 'note', text: '연락처 010-1111-2222' })).body.code, 'PII');
  assert.equal((await putDoc(env, staff.token, 'activities', 'a3', { leadId: 'l1', type: 'note', text: '' })).body.code, 'INVALID');
  assert.equal((await putDoc(env, admin, 'activities', 'a1', {}, { deleted: true })).body.code, 'APPEND_ONLY');
  const act = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(x => x.id === 'a1').data;
  assert.equal(act.by, staff.id, '기록자는 토큰 신원으로 고정');
  assert.equal((await putDoc(env, staff.token, 'credits', 'c1', { leadId: 'l1', type: 'accrue', amount: 15000 })).status, 403);
  assert.equal((await putDoc(env, admin, 'credits', 'c1', { leadId: 'l1', type: 'accrue', amount: 15000 })).status, 200);
  assert.equal((await putDoc(env, admin, 'credits', 'c1', { leadId: 'l1', type: 'accrue', amount: 1 })).body.code, 'APPEND_ONLY');
  assert.equal((await putDoc(env, staff.token, 'settings', 'main', { orgName: 'x' })).status, 403);
  assert.equal((await putDoc(env, admin, 'settings', 'other', { orgName: 'x' })).body.code, 'INVALID');
  const s = await putDoc(env, admin, 'settings', 'main', { orgName: ' WB센터 ', followupOffsets: [7, 3, 3, 99, 'x'], hubspot: { autoApproveQuick: 'yes', portal: { portalId: 'FAKE' }, map: { inspection: { pipelineId: 'default', stageMap: { inquiry: 'appointmentscheduled', bogus: 'x', won: 'bad id!' } } } } });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const settings = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(x => x.c === 'settings').data;
  assert.deepEqual([settings.orgName, settings.followupOffsets, settings.hubspot.autoApproveQuick, settings.hubspot.portal], ['WB센터', [3, 7], true, {}]);
  assert.deepEqual(settings.hubspot.map.inspection.stageMap, { inquiry: 'appointmentscheduled' });
});

test('고객 등급 저장은 기존 필드와 HubSpot 큐를 보존하고 이전 화면의 미전송 필드도 유지한다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env), staff = await makeStaff(env, admin, '가상직원');
  const read = async () => (await call(env, 'GET', '/api/docs', { token: staff.token })).body.docs.find(d => d.c === 'leads' && d.id === 'graded');
  await putDoc(env, staff.token, 'leads', 'graded', lead());
  const before = await read(), queueBefore = await queue(env, admin);
  assert.equal(before.data.customerGrade, '');
  const grade = await putDoc(env, staff.token, 'leads', 'graded', { ...before.data, customerGrade: 'D' }, { expectedUpdatedAt: before.updatedAt });
  assert.equal(grade.body.results[0].queued, 0);
  const graded = await read();
  assert.deepEqual(graded.data, { ...before.data, customerGrade: 'D' });
  assert.ok(graded.updatedAt > before.updatedAt);
  assert.deepEqual(await queue(env, admin), queueBefore, '이미 있던 승인 대기 큐도 수정하지 않는다');
  assert.equal(hs.calls.length, 0, '등급 저장은 HubSpot 통신을 하지 않는다');

  const stale = await putDoc(env, staff.token, 'leads', 'graded', { ...before.data, customerGrade: 'A' }, { expectedUpdatedAt: before.updatedAt });
  assert.equal(stale.body.results[0].code, 'STALE');
  const oldClient = { ...graded.data, memo: '확인 메모' };
  delete oldClient.customerGrade;
  assert.equal((await putDoc(env, staff.token, 'leads', 'graded', oldClient, { expectedUpdatedAt: graded.updatedAt })).body.results[0].queued, 0);
  const preserved = await read();
  assert.equal(preserved.data.customerGrade, 'D');
  for (const customerGrade of [null, [], 'E', 'd']) {
    const rejected = await putDoc(env, staff.token, 'leads', 'graded', { ...preserved.data, customerGrade }, { expectedUpdatedAt: preserved.updatedAt });
    assert.equal(rejected.body.results[0].code, 'INVALID');
  }
  assert.deepEqual(await read(), preserved, '잘못된 등급은 저장된 자료를 바꾸지 않는다');
  const cleared = await putDoc(env, staff.token, 'leads', 'graded', { ...preserved.data, customerGrade: '' }, { expectedUpdatedAt: preserved.updatedAt });
  assert.equal(cleared.body.results[0].queued, 0);
  assert.equal((await read()).data.customerGrade, '');
  assert.deepEqual(await queue(env, admin), queueBefore);
});

test('반영 큐 — 리드 생성은 contact(quick)+deal(quick), 단계 전이는 deal(review)로 합쳐지고, 기록은 note, 승인 작업은 원장만', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  const staff = await makeStaff(env, admin, '실장A');
  const r = await putDoc(env, staff.token, 'leads', 'l1', lead());
  assert.equal(r.body.results[0].queued, 2);
  let q = await queue(env, staff.token);
  assert.deepEqual(q.items.map(i => [i.kind, i.track, i.status]).sort(), [['contact', 'quick', 'pending'], ['deal', 'quick', 'pending']]);
  // 메모만 바꾸면 큐가 늘지 않는다(연락처 필드가 아니다)
  await putDoc(env, staff.token, 'leads', 'l1', lead({ memo: '메모' }));
  assert.equal((await queue(env, staff.token)).items.length, 2);
  // 단계 전이 → 같은 리드의 deal 줄에 합쳐지고 review 가 된다
  await putDoc(env, staff.token, 'leads', 'l1', lead({ stage: 'booked' }));
  q = await queue(env, staff.token);
  const deal = q.items.find(i => i.kind === 'deal');
  assert.deepEqual([q.items.length, deal.track, deal.payload.stage, deal.payload.transition], [2, 'review', 'booked', true]);
  // 전화 변경 → contact 줄 payload 갱신(줄 수 그대로)
  await putDoc(env, staff.token, 'leads', 'l1', lead({ stage: 'booked', phone: '010-0000-1111' }));
  q = await queue(env, staff.token);
  assert.equal(q.items.length, 2);
  assert.ok(q.items.find(i => i.kind === 'contact').payload.fields.includes('phone'));
  // 기록 → note
  await putDoc(env, staff.token, 'activities', 'a1', { leadId: 'l1', type: 'call', text: '통화', result: 'reached' });
  await putDoc(env, staff.token, 'activities', 'a2', { leadId: 'l1', type: 'hubspot', text: '동기화 메모' });
  q = await queue(env, staff.token);
  assert.equal(q.items.filter(i => i.kind === 'note').length, 1, 'hubspot 종류 기록은 노트로 보내지 않는다');
  assert.deepEqual(q.counts, { pending: 3, approved: 0, done: 0, failed: 0, rejected: 0 });
  // 승인은 원장만
  assert.equal((await call(env, 'POST', '/api/hubspot/queue', { token: staff.token, body: { op: 'approveAll' } })).status, 403);
  const noteId = q.items.find(i => i.kind === 'note').id;
  const rej = await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'reject', ids: [noteId] } });
  assert.equal(rej.body.changed, 1);
  const all = await approveQueue(env, admin);
  assert.deepEqual([all.body.changed, all.body.counts.approved, all.body.counts.rejected], [2, 2, 1]);
  const un = await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'unapprove', ids: [deal.id] } });
  assert.equal(un.body.changed, 1);
  // 원장이 승인한 딜 줄의 단계가 그 뒤에 바뀌면 승인은 무효 — 다시 승인 대기
  await approveQueue(env, admin, [deal.id]);
  assert.equal((await queue(env, admin, '?leadId=l1&status=approved')).items.length, 2, '연락처 줄 + 딜 줄');
  await putDoc(env, staff.token, 'leads', 'l1', lead({ stage: 'lost', phone: '010-0000-1111' }));
  const again = (await queue(env, admin, '?leadId=l1')).items.find(i => i.kind === 'deal');
  assert.deepEqual([again.id, again.status, again.payload.stage], [deal.id, 'pending', 'lost'], '승인 없이 다른 단계가 나가면 안 된다');
  const contact = (await queue(env, admin, '?status=pending')).items.find(i => i.kind === 'contact');
  assert.ok(contact, '연락처 속성도 변경 값을 다시 승인해야 한다');
  await approveQueue(env, admin, [contact.id]);
  await approveQueue(env, admin, [deal.id]);
  await putDoc(env, staff.token, 'leads', 'l1', lead({ stage: 'lost', phone: '010-0000-1111', memo: '같은 단계' }));
  assert.equal((await queue(env, admin, '?leadId=l1')).items.find(i => i.kind === 'deal').status, 'approved', '단계가 그대로면 승인은 유지');
  assert.equal((await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'approve', ids: ['bad'] } })).status, 400);
  assert.equal((await queue(env, admin, '?status=pending')).items.length, 0);
  assert.equal((await queue(env, admin, '?leadId=l1&status=approved')).items.length, 2);
});

test('빠른 입력 자동 승인을 켜면 contact·note 는 approved 로 태어나고 deal 전이는 pending, 연동을 끄면 큐가 생기지 않는다', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  await putDoc(env, admin, 'settings', 'main', { hubspot: { enabled: true, autoApproveQuick: true } });
  await putDoc(env, admin, 'leads', 'l1', lead());
  await putDoc(env, admin, 'activities', 'a1', { leadId: 'l1', type: 'note', text: '메모' });
  await putDoc(env, admin, 'leads', 'l1', lead({ stage: 'tested' }));
  const q = await queue(env, admin);
  assert.deepEqual(q.items.map(i => [i.kind, i.status]).sort(), [['contact', 'approved'], ['deal', 'pending'], ['note', 'approved']]);
  await putDoc(env, admin, 'settings', 'main', { hubspot: { enabled: false } });
  const r = await putDoc(env, admin, 'leads', 'l2', lead());
  assert.equal(r.body.results[0].queued, 0);
});

test('검사 여정 → 학원 등록으로 넘기면 검사 여정 딜은 성사로, 학원 딜은 트라이얼로 두 줄이 생긴다', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  await putDoc(env, admin, 'leads', 'l1', lead({ stage: 'upsell' }));
  await approveQueue(env, admin);
  await putDoc(env, admin, 'leads', 'l1', lead({ pipeline: 'academy', stage: 'trial' }));
  const q = await queue(env, admin, '?status=pending');
  const deals = q.items.filter(i => i.kind === 'deal').map(i => [i.payload.pipeline, i.payload.stage, i.track]).sort();
  assert.deepEqual(deals, [['academy', 'trial', 'quick'], ['inspection', 'won', 'review']]);
  const order = q.items.filter(i => i.kind === 'deal').sort((a, b) => a.createdAt - b.createdAt).map(i => i.payload.pipeline);
  assert.deepEqual(order, ['inspection', 'academy'], '검사 여정 성사가 학원 트라이얼보다 먼저 처리된다');
  // 되돌아오면 학원 등록 줄은 반려되고 검사 여정 줄 하나만 남는다
  const back = await putDoc(env, admin, 'leads', 'l1', lead({ pipeline: 'inspection', stage: 'interpreted' }));
  assert.equal(back.status, 200, JSON.stringify(back.body));
  const open = (await queue(env, admin, '?leadId=l1')).items.filter(i => i.kind === 'deal' && (i.status === 'pending' || i.status === 'approved'));
  assert.deepEqual(open.map(i => [i.payload.pipeline, i.payload.stage]), [['inspection', 'interpreted']]);
  assert.equal((await queue(env, admin, '?leadId=l1&status=rejected')).items.filter(i => i.payload.pipeline === 'academy').length, 1);
});

test('HubSpot 상태 — 토큰 없음 → connected:false, 토큰 있음 → 포털 정보를 설정 문서에 심는다, 원장만', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  const staff = await makeStaff(env, admin, '실장A');
  const none = await call(env, 'GET', '/api/hubspot/status', { token: admin });
  assert.deepEqual([none.status, none.body.connected, none.body.reason], [200, false, 'no_token']);
  assert.equal((await call(env, 'GET', '/api/hubspot/status', { token: staff.token })).status, 403);
  const hs = fakeHubspot();
  const env2 = envFor(hs);
  const admin2 = await setupAdmin(env2);
  const s = await call(env2, 'GET', '/api/hubspot/status', { token: admin2 });
  assert.deepEqual([s.body.connected, s.body.portal.portalId, s.body.portal.uiDomain], [true, '245', 'app-na2.hubspot.com']);
  assert.equal(hs.calls[0].auth, 'Bearer pat-test');
  const settingsDoc = (await call(env2, 'GET', '/api/docs', { token: admin2 })).body.docs.find(x => x.c === 'settings');
  assert.equal(settingsDoc.data.hubspot.portal.portalId, '245');
  await call(env2, 'GET', '/api/hubspot/status', { token: admin2 });
  const settingsAgain = (await call(env2, 'GET', '/api/docs', { token: admin2 })).body.docs.find(x => x.c === 'settings');
  assert.equal(settingsAgain.updatedAt, settingsDoc.updatedAt, '포털 정보가 같으면 설정 문서를 다시 쓰지 않는다(클라이언트 저장이 STALE 로 거절되지 않게)');
  assert.ok(!JSON.stringify(s.body).includes('pat-test'), '응답에 토큰이 새지 않는다');
  const bad = fakeHubspot({ 'GET /account-info/v3/details': () => new Response(JSON.stringify({ message: 'bad token' }), { status: 401 }) });
  const env3 = envFor(bad);
  const admin3 = await setupAdmin(env3);
  const s3 = await call(env3, 'GET', '/api/hubspot/status', { token: admin3 });
  assert.deepEqual([s3.body.connected, s3.body.reason], [false, 'HUBSPOT_AUTH']);
});

test('파이프라인 제안·속성 점검·생성', async () => {
  const hs = fakeHubspot();
  const env = envFor(hs);
  const admin = await setupAdmin(env);
  const p = await call(env, 'GET', '/api/hubspot/pipelines', { token: admin });
  assert.equal(p.body.pipelines.length, 2);
  assert.equal(p.body.suggested.inspection.stageMap.upsell, '3551668965');
  assert.deepEqual(p.body.suggested.academy.stageMap, { inquiry: 'a0', trial: 'a1', trial_review: 'a2', won: 'a6', lost: 'a7' });
  const props = await call(env, 'GET', '/api/hubspot/properties', { token: admin });
  assert.ok(props.body.missing.includes('wb_child_name') && props.body.present.includes('wb_source_channel'));
  const made = await call(env, 'POST', '/api/hubspot/properties', { token: admin });
  assert.equal(made.body.created.length, props.body.missing.length);
  assert.equal((await call(env, 'GET', '/api/hubspot/pipelines', { token: admin })).status, 200);
  const noToken = envFor();
  const a2 = await setupAdmin(noToken);
  assert.equal((await call(noToken, 'GET', '/api/hubspot/pipelines', { token: a2 })).status, 409);
});

test('학원 단계 호환 — 읽기·일반 수정은 이전 판정과 버전을 보존하고 자동 전송을 만들지 않는다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  const mapping = await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'old-academy', lead({ pipeline: 'academy', stage: 'trial' }));
  env.DB.database.prepare("UPDATE crm_documents SET data=json_set(data,'$.stage','at_risk','$.stageAt','2025-09-01','$.status','hold','$.outcome',json(?),'$.academyStatus','') WHERE collection='leads' AND id='old-academy'")
    .run(JSON.stringify({ status: 'hold', at: '2025-09-01', reason: '', note: '이전 판정' }));
  env.DB.database.prepare("DELETE FROM crm_sync_queue WHERE lead_id='old-academy'").run();
  const before = env.DB.database.prepare("SELECT data,updated_at FROM crm_documents WHERE collection='leads' AND id='old-academy'").get();
  const old = JSON.parse(before.data);
  const read = await call(env, 'GET', '/api/docs', { token: admin });
  const viewed = read.body.docs.find(d => d.id === 'old-academy');
  assert.equal(viewed.updatedAt, before.updated_at);
  assert.deepEqual(viewed.data, old, '읽기만으로 저장 내용·버전을 바꾸지 않는다');
  const edited = await putDoc(env, admin, 'leads', 'old-academy', { ...old, memo: '일반 메모 수정' }, { expectedUpdatedAt: before.updated_at });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.results[0].queued, 0, '이전 상태 backfill은 전송 큐를 만들지 않는다');
  const after = JSON.parse(env.DB.database.prepare("SELECT data FROM crm_documents WHERE collection='leads' AND id='old-academy'").get().data);
  ['stage', 'stageAt', 'status', 'outcome'].forEach(k => assert.deepEqual(after[k], old[k]));
  assert.equal(after.academyStatus, '이탈위험');
  assert.deepEqual((await queue(env, admin, '?leadId=old-academy')).items, []);
  assert.equal((await putDoc(env, admin, 'leads', 'invalid-legacy', lead({ pipeline: 'academy', stage: 'active' }))).status, 400);
  const selected = await putDoc(env, admin, 'leads', 'old-academy', { ...old, stage: 'trial_review' });
  assert.equal(selected.status, 200);
  const changed = JSON.parse(env.DB.database.prepare("SELECT data FROM crm_documents WHERE collection='leads' AND id='old-academy'").get().data);
  assert.equal(changed.academyStatus, '이탈위험', '담당자가 영업 단계를 선택해도 이전 등록 후 상태가 사라지지 않는다');
  const items = (await queue(env, admin, '?leadId=old-academy')).items;
  assert.ok(items.some(i => i.kind === 'deal' && i.payload.stage === 'trial_review'));
  assert.ok(items.every(i => i.status === 'pending'));
  env.DB.database.prepare("UPDATE crm_documents SET data=json_set(data,'$.hubspot.map.academy.stageMap.active','old-active') WHERE collection='settings' AND id='main'").run();
  const settings = await putDoc(env, admin, 'settings', 'main', { hubspot: { map: mapping } });
  assert.equal(settings.status, 200);
  const savedMap = JSON.parse(env.DB.database.prepare("SELECT data FROM crm_documents WHERE collection='settings' AND id='main'").get().data).hubspot.map.academy.stageMap;
  assert.equal(savedMap.active, 'old-active', '기존 매핑은 삭제하지 않지만 신규 단계 매핑으로 쓰지 않는다');
});

test('이전 학원 딜 큐는 현재 단계로 바꿔 보내지 않고 외부 쓰기 전에 보류한다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'old-queue', lead({ pipeline: 'academy', stage: 'won' }));
  env.DB.database.prepare("DELETE FROM crm_sync_queue WHERE lead_id='old-queue' AND kind='contact'").run();
  env.DB.database.prepare("UPDATE crm_sync_queue SET status='approved',payload=json_set(payload,'$.stage','active') WHERE lead_id='old-queue' AND kind='deal'").run();
  const count = hs.calls.length;
  const sent = await flushQueue(env, 5);
  assert.deepEqual([sent.done, sent.failed, sent.results[0].code], [0, 1, 'LEGACY_STAGE']);
  assert.equal(hs.calls.slice(count).filter(c => ['POST', 'PATCH', 'DELETE'].includes(c.method)).length, 0, '연락처 생성까지 포함해 원격 쓰기가 없다');
  const item = (await queue(env, admin, '?leadId=old-queue')).items[0];
  assert.equal(item.payload.stage, 'active');
  assert.equal(item.status, 'failed');
  assert.ok(item.error.startsWith('LEGACY_STAGE:'));
});

test('push — 승인된 큐를 HubSpot 에 쓴다: 연락처 생성(중복 검색 먼저)·딜 생성·노트, 리드에 id 가 심기고 연결표가 남는다', async () => {
  const hs = fakeHubspot();
  const env = envFor(hs);
  const admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'l1', lead({ stage: 'tested', inspection: { type: '웩슬러', date: '2026-10-01' } }));
  await putDoc(env, admin, 'activities', 'a1', { leadId: 'l1', type: 'consult', text: '첫 상담', result: 'reached' });
  const before = await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} });
  assert.deepEqual([before.body.done, before.body.remaining], [0, 0], '승인 전에는 아무것도 보내지 않는다');
  await approveQueue(env, admin);
  const pushed = await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} });
  assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
  assert.deepEqual([pushed.body.done, pushed.body.failed, pushed.body.remaining], [3, 0, 0]);
  const paths = hs.calls.map(c => c.method + ' ' + c.path);
  assert.ok(paths.includes('POST /crm/v3/objects/contacts/search'), '만들기 전에 중복을 찾는다');
  assert.ok(paths.includes('POST /crm/v3/objects/contacts') && paths.includes('POST /crm/v3/objects/deals') && paths.includes('POST /crm/v3/objects/notes'));
  const contactCreate = hs.calls.find(c => c.method === 'POST' && c.path === '/crm/v3/objects/contacts');
  assert.deepEqual([contactCreate.body.properties.firstname, contactCreate.body.properties.phone, contactCreate.body.properties.wb_source_channel], ['보호자A', '010-0000-0000', '맘카페']);
  assert.equal(contactCreate.body.properties.wb_child_name, undefined, '포털에 없는 속성은 보내지 않는다(캐시된 속성 목록)');
  const dealCreate = hs.calls.find(c => c.method === 'POST' && c.path === '/crm/v3/objects/deals');
  assert.deepEqual([dealCreate.body.properties.pipeline, dealCreate.body.properties.dealstage, dealCreate.body.associations[0].to.id], ['default', 'decisionmakerboughtin', '1001']);
  const note = hs.calls.find(c => c.method === 'POST' && c.path === '/crm/v3/objects/notes');
  assert.ok(note.body.properties.hs_note_body.includes('[상담]') && note.body.properties.hs_note_body.includes('첫 상담'));
  const docs = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs;
  const l1 = docs.find(d => d.id === 'l1').data;
  assert.equal(l1.hubspot.contactId, '1001');
  assert.equal(l1.hubspot.deals.inspection.dealId, 'd1002');
  assert.equal(docs.find(d => d.id === 'a1').data.hubspot.noteId, 'n1003');
  assert.equal(docs.find(d => d.id === 'l1').updatedBy, 'hubspot');
  const link = env.DB.database.prepare('SELECT * FROM crm_hs_links').all();
  assert.deepEqual([link.length, link[0].contact_id, link[0].lead_id], [1, '1001', 'l1']);
  // 단계 전이 → 기존 딜 PATCH, 연락처는 PATCH(생성 안 함)
  await putDoc(env, admin, 'leads', 'l1', lead({ stage: 'won', inspection: { type: '웩슬러', date: '2026-10-01' } }));
  await approveQueue(env, admin);
  const n0 = hs.calls.length;
  const p2 = await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} });
  assert.equal(p2.body.done, 2);
  const after = hs.calls.slice(n0).map(c => c.method + ' ' + c.path);
  assert.ok(after.includes('PATCH /crm/v3/objects/deals/d1002') && after.includes('PATCH /crm/v3/objects/contacts/1001'));
  assert.ok(!after.includes('POST /crm/v3/objects/contacts'));
  const dealPatch = hs.calls.slice(n0).find(c => c.path === '/crm/v3/objects/deals/d1002');
  assert.equal(dealPatch.body.properties.dealstage, 'closedwon');
  assert.ok(dealPatch.body.properties.closedate);
  const contactPatch = hs.calls.slice(n0).find(c => c.path === '/crm/v3/objects/contacts/1001');
  assert.equal(contactPatch.body.properties.lifecyclestage, 'customer');
  // 이미 있는 연락처는 검색으로 찾아 연결만 한다
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 1, results: [{ id: '555', properties: { firstname: '기존', lastname: '' } }] });
  await putDoc(env, admin, 'leads', 'l2', lead({ name: '기존', phone: '010-0000-2222' }));
  await approveQueue(env, admin);
  const n1 = hs.calls.length;
  await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} });
  const created = hs.calls.slice(n1).filter(c => c.method === 'POST' && c.path === '/crm/v3/objects/contacts');
  assert.equal(created.length, 0);
  const l2 = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(d => d.id === 'l2').data;
  assert.equal(l2.hubspot.contactId, '555');
  // 같은 연락처가 이미 l2 에 연결돼 있다 — l3 은 가로채지 못하고 실패로 남는다
  await putDoc(env, admin, 'leads', 'l3', lead({ name: '형제', phone: '010-0000-2222' }));
  await approveQueue(env, admin);
  const p3 = await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} });
  assert.ok(p3.body.failed >= 1);
  const failedRow = (await queue(env, admin, '?leadId=l3&status=failed')).items[0];
  assert.match(failedRow.error, /LINKED/);
  assert.equal(env.DB.database.prepare('SELECT lead_id FROM crm_hs_links WHERE contact_id=?').get('555').lead_id, 'l2', '연결표가 바뀌지 않는다');
  // HubSpot 왕복 사이에 직원이 고친 메모는 살아남는다(문서 전체가 아니라 hubspot 필드만 고친다)
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 0, results: [] });
  hs.routes['POST /crm/v3/objects/contacts'] = async c => { const blocked = await putDoc(env, admin, 'leads', 'l4', lead({ name: '보호자D', phone: '010-0000-4444', memo: '왕복 중 고친 메모' })); assert.equal(blocked.body.code, 'SYNC_BUSY'); return { id: '4444', properties: c.body.properties }; };
  await putDoc(env, admin, 'leads', 'l4', lead({ name: '보호자D', phone: '010-0000-4444', memo: '처음 메모' }));
  await approveQueue(env, admin);
  await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} });
  const l4 = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(d => d.id === 'l4').data;
  assert.deepEqual([l4.memo, l4.hubspot.contactId], ['처음 메모', '4444']);
});

test('push — 매핑 없는 딜은 failed(UNMAPPED), 매핑을 추가하면 다시 검토로, 429 는 멈추고 큐를 남긴다, 지운 리드는 실패', async () => {
  const hs = fakeHubspot();
  const env = envFor(hs);
  const admin = await setupAdmin(env);
  await putDoc(env, admin, 'leads', 'l1', lead());
  const pending = (await queue(env, admin)).items;
  await approveQueue(env, admin, [pending.find(i => i.kind === 'contact').id]);
  assert.equal((await flushQueue(env, 5)).done, 1);
  await approveQueue(env, admin, [pending.find(i => i.kind === 'deal').id]);
  const r = await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} });
  assert.deepEqual([r.body.done, r.body.failed], [0, 1]);
  let q = await queue(env, admin, '?status=failed');
  assert.ok(/UNMAPPED/.test(q.items[0].error));
  await saveMapping(env, admin, hs);
  const retry = await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'retry', ids: [q.items[0].id] } });
  assert.equal(retry.body.review, 1);
  assert.equal((await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} })).body.done, 0);
  await approveQueue(env, admin, [q.items[0].id]);
  assert.equal((await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} })).body.done, 1);
  // 429
  hs.routes['PATCH /crm/v3/objects/contacts/*'] = () => new Response(JSON.stringify({ message: 'rate limit' }), { status: 429 });
  await putDoc(env, admin, 'leads', 'l1', lead({ phone: '010-0000-3333' }));
  await approveQueue(env, admin);
  const lim = await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} });
  assert.deepEqual([lim.body.done, lim.body.failed, lim.body.stopped, lim.body.remaining], [0, 0, 'HUBSPOT_RATE', 1]);
  // 지운 리드의 열린 큐 줄은 반려로 닫힌다 — 보낼 것이 없다
  delete hs.routes['PATCH /crm/v3/objects/contacts/*'];
  hs.routes['PATCH /crm/v3/objects/contacts/*'] = c => ({ id: c.path.split('/').pop() });
  await putDoc(env, admin, 'leads', 'l1', {}, { deleted: true });
  const gone = await call(env, 'POST', '/api/hubspot/push', { token: admin, body: {} });
  assert.deepEqual([gone.body.done, gone.body.failed, gone.body.remaining], [0, 0, 0]);
  assert.equal((await queue(env, admin, '?leadId=l1&status=rejected')).items.length, 1);
  // flushQueue 를 직접(크론 경로) — 토큰 없으면 코드로 알린다
  const none = await flushQueue({ DB: new TestD1() }, 5);
  assert.deepEqual([none.ok, none.code], [false, 'HUBSPOT_NO_TOKEN']);
});

test('보호자 없는 신규 연락처 — 이름·이메일 없이 외부 생성하지 않고 이메일 보완 후 재시도', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  assert.equal((await putDoc(env, admin, 'leads', 'nameless-new', lead({ name: '', email: '' }))).status, 200);
  await approveQueue(env, admin);
  const held = await flushQueue(env, 5);
  assert.equal(held.done, 0);
  assert.equal(held.results[0].code, 'CONTACT_IDENTITY_REQUIRED');
  const failed = (await queue(env, admin, '?leadId=nameless-new')).items.filter(i => i.status === 'failed');
  assert.equal(failed.length, 1);
  assert.match(failed[0].error, /보호자 이름 또는 이메일/);
  assert.equal(hs.calls.filter(c => c.method === 'POST' && c.path === '/crm/v3/objects/contacts').length, 0);
  assert.equal(JSON.parse((await storedLead(env, 'nameless-new')).data).name, '');
  assert.equal((await putDoc(env, admin, 'leads', 'nameless-new', lead({ name: '', email: 'sample@example.test' }))).status, 200);
  assert.equal((await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'retry', ids: [failed[0].id] } })).status, 200);
  await approveQueue(env, admin);
  const sent = await flushQueue(env, 5);
  assert.equal(sent.failed, 0, JSON.stringify(sent));
  const created = hs.calls.filter(c => c.method === 'POST' && c.path === '/crm/v3/objects/contacts');
  assert.equal(created.length, 1);
  assert.equal(created[0].body.properties.email, 'sample@example.test');
  assert.equal(Object.hasOwn(created[0].body.properties, 'firstname'), false);
  assert.equal(Object.hasOwn(created[0].body.properties, 'lastname'), false);
});

test('보호자 없는 수동 반영 — 전화로 찾은 기존 연락처는 이름·이메일 없이도 연결하고 이름은 보존', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  const remote = { id: 'matched', properties: { firstname: '가상보호', lastname: '김', phone: '010-0000-0000' } };
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 1, results: [remote] });
  hs.routes['PATCH /crm/v3/objects/contacts/matched'] = c => { Object.assign(remote.properties, c.body.properties); return remote; };
  await putDoc(env, admin, 'leads', 'nameless-match', lead({ name: '', email: '' }));
  await approveQueue(env, admin);
  const sent = await flushQueue(env, 5);
  assert.equal(sent.failed, 0, JSON.stringify(sent));
  assert.equal(sent.done, 2);
  assert.equal(hs.calls.filter(c => c.method === 'POST' && c.path === '/crm/v3/objects/contacts').length, 0);
  assert.deepEqual([remote.properties.firstname, remote.properties.lastname], ['가상보호', '김']);
  const stored = JSON.parse((await storedLead(env, 'nameless-match')).data);
  assert.equal(stored.name, '');
  assert.equal(stored.hubspot.contactId, 'matched');
});

test('pull — 변경분 연락처를 리드로 들여오고(딜 → 단계), 미반영 큐가 있는 리드는 건너뛰고, 커서가 남는다', async () => {
  const hs = fakeHubspot({
    'POST /crm/v3/objects/contacts/search': c => {
      const since = c.body.filterGroups[0].filters[0];
      if (since.propertyName === 'lastmodifieddate' && Number(since.value) > 1700000000000) return { total: 0, results: [] };
      return { total: 2, results: [
        { id: '901', updatedAt: '2026-10-01T00:00:00Z', properties: { firstname: '보호', lastname: '김', phone: '01000005555', wb_source_channel: '당근', lastmodifieddate: '1700000000000', createdate: '2026-09-01T00:00:00Z' } },
        { id: '902', updatedAt: '2026-10-02T00:00:00Z', properties: { firstname: 'B', wb_crm_lead_id: 'local1', lastmodifieddate: '1700000000500' } }
      ] };
    },
    'POST /crm/v4/associations/contacts/deals/batch/read': () => ({ results: [{ from: { id: '901' }, to: [{ toObjectId: 'd77' }] }] }),
    'POST /crm/v3/objects/deals/batch/read': () => ({ results: [{ id: 'd77', properties: { pipeline: 'default', dealstage: 'contractsent', hs_lastmodifieddate: '2026-09-20T00:00:00Z' } }] })
  });
  const env = envFor(hs);
  const admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'local1', lead({ name: '로컬B', memo: '우리 메모' }));
  // local1 에는 미반영 큐가 있다 → 첫 pull 에서 건너뛰고 retry 목록에 남는다
  let r = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: { full: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.created, r.body.updated, r.body.conflicts, r.body.more, r.body.retry], [1, 0, 1, false, 1]);
  let docs = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs;
  const imported = docs.find(d => d.id === 'hs_901').data;
  assert.deepEqual([imported.name, imported.phone, imported.channel, imported.stage, imported.pipeline, imported.hubspot.contactId, imported.hubspot.deals.inspection.dealId, imported.createdAt, imported.owner],
    ['김보호', '010-0000-5555', '당근', 'interpreted', 'inspection', '901', 'd77', '2026-09-01', 'admin']);
  assert.equal(docs.find(d => d.id === 'local1').data.name, '로컬B');
  // 큐를 비우면 증분 pull 이 커서와 상관없이 건너뛴 연락처를 id 로 다시 읽어 local1 에 들여온다 — wb_crm_lead_id 로 연결되고 메모는 지킨다
  await approveQueue(env, admin);
  const ids = (await queue(env, admin, '?status=approved')).items.map(i => i.id);
  env.DB.database.prepare("UPDATE crm_sync_queue SET status='done'").run();
  assert.ok(ids.length);
  hs.routes['POST /crm/v3/objects/contacts/batch/read'] = c => ({ results: c.body.inputs.filter(i => i.id === '902').map(() => ({ id: '902', updatedAt: '2026-10-02T00:00:00Z', properties: { firstname: 'B', wb_crm_lead_id: 'local1', lastmodifieddate: '1700000000500' } })) });
  r = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: {} });
  assert.deepEqual([r.body.created, r.body.updated, r.body.conflicts, r.body.retry], [0, 1, 0, 0]);
  assert.ok(hs.calls.some(c => c.path === '/crm/v3/objects/contacts/batch/read'));
  docs = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs;
  const local = docs.find(d => d.id === 'local1').data;
  assert.deepEqual([local.name, local.memo, local.hubspot.contactId], ['B', '우리 메모', '902']);
  const links = env.DB.database.prepare('SELECT contact_id, lead_id FROM crm_hs_links ORDER BY contact_id').all().map(r => ({ contact_id: r.contact_id, lead_id: r.lead_id }));
  assert.deepEqual(links, [{ contact_id: '901', lead_id: 'hs_901' }, { contact_id: '902', lead_id: 'local1' }]);
  // 고정된 시간 창의 끝까지 완료했고 다음 검색에는 겹침이 적용된다
  const cursor = JSON.parse(env.DB.database.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").get().value);
  assert.equal(cursor.since, cursor.windowUntil); assert.ok(cursor.since > 1700000000501);
  r = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: {} });
  assert.deepEqual([r.body.seen, r.body.created], [1, 0]); // 연결된 연락처 순환 보정
  const status = await call(env, 'GET', '/api/hubspot/status', { token: admin });
  assert.ok(status.body.pull.since >= cursor.since);
  // 원장이 지운 리드는 전체 가져오기로도 되살아나지 않는다
  await putDoc(env, admin, 'leads', 'hs_901', {}, { deleted: true });
  r = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: { full: true } });
  assert.equal(r.body.deleted, 1);
  assert.equal((await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(d => d.id === 'hs_901').deleted, true);
  // HubSpot 쪽 이름에 전화 패턴이 섞인 연락처는 들여오지 않고 invalid 로 센다
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 1, results: [{ id: '903', updatedAt: '2026-10-03T00:00:00Z', properties: { firstname: '엄마 010-1111-2222', lastmodifieddate: '1700000000900' } }] });
  r = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: { full: true } });
  assert.deepEqual([r.body.invalid, r.body.created], [1, 0]);
});

async function makePartner(env, admin, name) {
  const id = 'pt_' + name.length + Math.random().toString(36).slice(2, 8);
  const r = await putDoc(env, admin, 'partners', id, { name, kind: '수학', phone: '010-0000-9999', terms: { inbound: '검사비 20% 할인', outbound: '첫 달 10% 할인' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const link = await call(env, 'POST', '/api/partners', { token: admin, body: { op: 'link', partnerId: id } });
  assert.equal(link.status, 200, JSON.stringify(link.body));
  const ex = await call(env, 'POST', '/api/partner/link-exchange', { body: { code: link.body.code } });
  assert.equal(ex.status, 200, JSON.stringify(ex.body));
  return { id, token: ex.body.token, code: link.body.code };
}

test('파트너 — 등록은 원장만, 링크는 1회, 파트너 토큰은 /api/partner/* 만 열고 응답에 전화·메모가 없다', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  const staff = await makeStaff(env, admin, '실장A');
  assert.equal((await putDoc(env, staff.token, 'partners', 'pt_x', { name: '가나수학' })).status, 403);
  assert.equal((await putDoc(env, admin, 'partners', 'pt_x', { name: '가나수학', memo: '담당 010-1111-2222' })).body.code, 'PII');
  const partner = await makePartner(env, admin, '가나수학');
  assert.equal((await call(env, 'POST', '/api/partner/link-exchange', { body: { code: partner.code } })).status, 401, '코드는 한 번만');
  assert.equal((await call(env, 'POST', '/api/partners', { token: staff.token, body: { op: 'link', partnerId: partner.id } })).status, 403);
  const me = await call(env, 'GET', '/api/partner/me', { token: partner.token });
  assert.deepEqual([me.body.partner.name, me.body.partner.terms.inbound, me.body.stats.inbound], ['가나수학', '검사비 20% 할인', 0]);
  assert.ok(!JSON.stringify(me.body).includes('010-'), '파트너 응답에 전화번호가 없다');
  assert.equal((await call(env, 'GET', '/api/docs', { token: partner.token })).status, 401, '파트너 토큰으로 직원 API 를 열 수 없다');
  assert.equal((await call(env, 'GET', '/api/portal/link?leadId=p1', { token: partner.token })).status, 401);
  assert.equal((await call(env, 'POST', '/api/portal/link', { token: partner.token, body: { leadId: 'p1', familyId: '101', expectedUpdatedAt: 0 } })).status, 401);
  assert.equal((await call(env, 'POST', '/api/portal/refresh', { token: partner.token, body: { leadId: 'p1', expectedUpdatedAt: 0 } })).status, 401);
  assert.equal((await call(env, 'GET', '/api/partner/me', { token: staff.token })).status, 401, '직원 토큰으로 파트너 API 를 열 수 없다');
});

test('파트너 포털 — 소개 보내기 → 센터 리드(채널 파트너)·반영 큐·기록, 동의·PII·상한, 중지되면 막힘', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  const partner = await makePartner(env, admin, '가나수학');
  const noConsent = await call(env, 'POST', '/api/partner/referrals', { token: partner.token, body: { name: '보호자B', phone: '01000001234', childName: '아이', grade: '초4' } });
  assert.deepEqual([noConsent.status, noConsent.body.code], [400, 'CONSENT']);
  assert.equal((await call(env, 'POST', '/api/partner/referrals', { token: partner.token, body: { name: '보호자B', consent: true, memo: '연락 010-1111-2222' } })).body.code, 'PII');
  assert.equal((await call(env, 'POST', '/api/partner/referrals', { token: partner.token, body: { consent: true } })).body.code, 'INVALID');
  assert.equal((await call(env, 'POST', '/api/partner/referrals', { token: partner.token, body: { name: '김엄마 010-1234-5678', childName: '아이', consent: true } })).body.code, 'PII');
  const made = await call(env, 'POST', '/api/partner/referrals', { token: partner.token, body: { name: '보호자B', phone: '01000001234', childName: '아이', grade: '초4', memo: '독해가 약해요', consent: true } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual([made.body.referral.name, made.body.referral.stage, made.body.referral.childName], ['보호자B', '접수', '아이']);
  const docs = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs;
  const lead = docs.find(d => d.c === 'leads' && d.data.name === '보호자B');
  assert.deepEqual([lead.data.channel, lead.data.partnerId, lead.data.phone, lead.data.channelNote, lead.updatedBy], ['파트너', partner.id, '010-0000-1234', '가나수학', 'partner:' + partner.id]);
  assert.ok(lead.data.source.includes('파트너 가나수학 소개') && lead.data.source.includes('독해가 약해요'));
  assert.ok(docs.some(d => d.c === 'activities' && d.data.leadId === lead.id && /포털/.test(d.data.text)));
  const q = await queue(env, admin, '?leadId=' + lead.id);
  assert.deepEqual(q.items.map(i => i.kind).sort(), ['contact', 'deal']);
  const list = await call(env, 'GET', '/api/partner/referrals', { token: partner.token });
  assert.equal(list.body.inbound.length, 1);
  assert.equal(list.body.inbound[0].phone, undefined);
  assert.equal(list.body.inbound[0].customerGrade, undefined);
  // 센터가 단계를 옮기면 포털엔 거친 단계만
  await putDoc(env, admin, 'leads', lead.id, Object.assign({}, lead.data, { stage: 'upsell', customerGrade: 'D' }));
  assert.equal((await call(env, 'GET', '/api/partner/referrals', { token: partner.token })).body.inbound[0].customerGrade, undefined);
  assert.equal((await call(env, 'GET', '/api/partner/referrals', { token: partner.token })).body.inbound[0].stage, '검사 완료');
  // 하루 상한
  for (let i = 0; i < 19; i++) await call(env, 'POST', '/api/partner/referrals', { token: partner.token, body: { name: '보호자' + i, childName: '아이' + i, consent: true } });
  assert.equal((await call(env, 'POST', '/api/partner/referrals', { token: partner.token, body: { name: '보호자Z', childName: '아이Z', consent: true } })).status, 429);
  // 일시 중지 → 토큰이 있어도 막힌다
  const pdoc = docs.find(d => d.c === 'partners' && d.id === partner.id).data;
  await putDoc(env, admin, 'partners', partner.id, Object.assign({}, pdoc, { status: 'paused' }));
  assert.equal((await call(env, 'GET', '/api/partner/me', { token: partner.token })).status, 401);
  assert.equal((await call(env, 'POST', '/api/partners', { token: admin, body: { op: 'link', partnerId: partner.id } })).status, 409);
  const rv = await call(env, 'POST', '/api/partners', { token: admin, body: { op: 'revoke', partnerId: partner.id } });
  assert.equal(rv.body.revokedTokens, 1);
});

test('문길 수신은 파트너 소개의 리드 저장과 자동 승인 사이에 끼어들지 않는다', async () => {
  const env = envFor(), admin = await setupAdmin(env), key = await mungilKey(env);
  const partner = await makePartner(env, admin, '가상수학');
  await putDoc(env, admin, 'settings', 'main', { hubspot: { enabled: true, autoApproveQuick: true } });
  const incoming = booking();
  let concurrent;
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (!sql.startsWith('INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted) VALUES')) return statement;
    const run = statement.run.bind(statement);
    statement.run = async () => {
      const saved = await run();
      if (statement.args[0] === 'leads') concurrent = await intake(env, key, incoming);
      return saved;
    };
    return statement;
  };
  const referral = await call(env, 'POST', '/api/partner/referrals', { token: partner.token,
    body: { consent: true, name: '가상 소개 보호자', phone: incoming.phone, childName: incoming.childName } });
  assert.equal(referral.status, 200);
  assert.equal(concurrent.status, 503);
  assert.equal((await intake(env, key, incoming)).status, 200);
  assert.ok((await queue(env, admin)).items.every(i => i.status === 'pending' && i.error.includes('다시 검토')));
});

test('나가는 소개 — 직원이 동의와 함께 만들고, 파트너는 자기 것만 보고 상태·메모만 바꾼다, 리드·파트너 존재 검사', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  const staff = await makeStaff(env, admin, '실장A');
  const partner = await makePartner(env, admin, '가나수학');
  const other = await makePartner(env, admin, '다라영어');
  await putDoc(env, staff.token, 'leads', 'l1', lead({ child: { name: '아이', grade: '초5' }, customerGrade: 'D' }));
  assert.equal((await putDoc(env, staff.token, 'referrals', 'r1', { leadId: 'l1', partnerId: partner.id, note: '수학 보강' })).body.code, 'CONSENT');
  assert.equal((await putDoc(env, staff.token, 'referrals', 'r1', { leadId: 'nope', partnerId: partner.id, consent: true })).body.code, 'INVALID');
  assert.equal((await putDoc(env, staff.token, 'referrals', 'r1', { leadId: 'l1', partnerId: 'pt_none', consent: true })).body.code, 'INVALID');
  assert.equal((await putDoc(env, staff.token, 'leads', 'l2', lead({ channel: '파트너', partnerId: 'pt_none' }))).body.code, 'INVALID');
  const ok = await putDoc(env, staff.token, 'referrals', 'r1', { leadId: 'l1', partnerId: partner.id, note: '수학 보강 권함', consent: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const mine = await call(env, 'GET', '/api/partner/referrals', { token: partner.token });
  assert.deepEqual([mine.body.outbound.length, mine.body.outbound[0].childName, mine.body.outbound[0].grade, mine.body.outbound[0].status, mine.body.outbound[0].note], [1, '아이', '초5', 'sent', '수학 보강 권함']);
  assert.equal(mine.body.outbound[0].phone, undefined);
  assert.equal(mine.body.outbound[0].customerGrade, undefined);
  assert.equal((await call(env, 'GET', '/api/partner/referrals', { token: other.token })).body.outbound.length, 0, '다른 파트너에게는 안 보인다');
  assert.equal((await call(env, 'POST', '/api/partner/referrals/r1/status', { token: other.token, body: { status: 'enrolled' } })).status, 404);
  assert.equal((await call(env, 'POST', '/api/partner/referrals/r1/status', { token: partner.token, body: { status: 'bogus' } })).status, 400);
  assert.equal((await call(env, 'POST', '/api/partner/referrals/r1/status', { token: partner.token, body: { status: 'enrolled', note: '연락처 010-1111-2222' } })).body.code, 'PII');
  const up = await call(env, 'POST', '/api/partner/referrals/r1/status', { token: partner.token, body: { status: 'enrolled', note: '10월부터 수강' } });
  assert.deepEqual([up.status, up.body.referral.status, up.body.referral.partnerNote], [200, 'enrolled', '10월부터 수강']);
  assert.match(up.body.referral.statusAt, /^\d{4}-\d{2}-\d{2}$/);
  const doc = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(d => d.c === 'referrals' && d.id === 'r1');
  assert.deepEqual([doc.data.status, doc.data.by, doc.updatedBy], ['enrolled', staff.id, 'partner:' + partner.id]);
  // 직원이 상태를 고쳐도 리드·파트너는 고정
  const edit = await putDoc(env, staff.token, 'referrals', 'r1', { leadId: 'other', partnerId: other.id, status: 'declined', consent: false });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  const after = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs.find(d => d.c === 'referrals' && d.id === 'r1').data;
  assert.deepEqual([after.leadId, after.partnerId, after.status, after.consent], ['l1', partner.id, 'declined', true]);
  const stats = await call(env, 'GET', '/api/partner/me', { token: partner.token });
  assert.deepEqual([stats.body.stats.outbound, stats.body.stats.outboundDeclined], [1, 1]);
});

test('내보내기는 원장만 — 문서·직원·큐·연결표', async () => {
  const env = envFor();
  const admin = await setupAdmin(env);
  const staff = await makeStaff(env, admin, '실장A');
  await putDoc(env, admin, 'leads', 'l1', lead());
  assert.equal((await call(env, 'GET', '/api/export', { token: staff.token })).status, 403);
  const ex = await call(env, 'GET', '/api/export', { token: admin });
  assert.equal(ex.status, 200);
  assert.ok(ex.body.docs.length >= 1 && ex.body.staff.length === 1 && ex.body.queue.length === 2 && Array.isArray(ex.body.links));
  assert.match(ex.headers.get('content-disposition'), /wb-crm-export-/);
});

const membership = (program = 'friend', overrides = {}) => ({ leadId: 'rel-lead', program, startDate: '2025-01-01', status: 'active', benefitState: 'unchecked', ...overrides });
const programExam = (membershipId, overrides = {}) => ({ membershipId, cycleStart: '2025-01-01', cycleEnd: '2025-03-31', dueDate: '2025-03-31', ...overrides });
const relationWrite = (env, token, c, id, data, at = 0) => putDoc(env, token, c, id, data, { expectedUpdatedAt: at });
async function relationDoc(env, token, c, id) {
  return (await call(env, 'GET', '/api/docs', { token })).body.docs.find(d => d.c === c && d.id === id);
}

// 두 요청이 같은 이전 버전을 읽은 뒤 함께 진행해야 DB CAS를 실제로 검증한다.
async function raceWrites(env, collection, ids, writes) {
  const prepare = env.DB.prepare.bind(env.DB);
  let reads = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  env.DB.prepare = sql => {
    const s = prepare(sql), first = s.first.bind(s);
    if (sql === 'SELECT data,updated_at,updated_by,deleted FROM crm_documents WHERE collection=? AND id=? LIMIT 1') s.first = async () => {
      const row = await first();
      if (s.args[0] === collection && ids.includes(s.args[1]) && reads < 2) { if (++reads === 2) release(); await gate; }
      return row;
    };
    return s;
  };
  try { return await Promise.all(writes.map(write => write())); }
  finally { env.DB.prepare = prepare; }
}

test('관계 참여 — 직원 저장·고객 참조·고정 id·필수 CAS, 파트너 차단과 HubSpot 분리', async () => {
  const env = envFor(), admin = await setupAdmin(env), staff = await makeStaff(env, admin, '관계 담당');
  const id = 'rel-lead__friend', raw = membership();
  assert.equal((await relationWrite(env, staff.token, 'memberships', id, raw)).body.code, 'INVALID', '없는 고객은 연결하지 않는다');
  await putDoc(env, admin, 'leads', 'rel-lead', lead({ stage: 'won' }));
  const queueBefore = await queue(env, admin);
  assert.equal((await putDoc(env, staff.token, 'memberships', id, raw)).body.code, 'INVALID', '버전 생략은 거절한다');
  assert.equal((await putDoc(env, staff.token, 'memberships', id, raw, { expectedUpdatedAt: '0' })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'memberships', 'random-id', raw)).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'memberships', id, { ...raw, note: 'a@example.test' })).body.code, 'PII');
  const created = await relationWrite(env, staff.token, 'memberships', id, raw);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.results[0].queued, 0);
  let doc = await relationDoc(env, admin, 'memberships', id);
  assert.equal(doc.data.owner, staff.id);
  assert.equal((await relationWrite(env, staff.token, 'memberships', id, { ...raw, program: 'supporter' }, doc.updatedAt)).body.code, 'IMMUTABLE');
  assert.equal((await relationWrite(env, staff.token, 'memberships', id, raw)).body.code, 'STALE');
  const race = await raceWrites(env, 'memberships', [id], ['한 번', '다른 메모'].map(note => () => relationWrite(env, staff.token, 'memberships', id, { ...raw, note }, doc.updatedAt)));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  assert.equal(race.find(r => r.status === 409).body.code, 'STALE');
  doc = await relationDoc(env, admin, 'memberships', id);
  assert.ok(['한 번', '다른 메모'].includes(doc.data.note));
  assert.equal((await relationWrite(env, staff.token, 'memberships', 'rel-lead__supporter', membership('supporter'))).status, 200, '동일 고객의 다른 프로그램은 독립 기록이다');
  assert.deepEqual((await queue(env, admin)).items, queueBefore.items, '프로그램 저장은 딜·메모 큐를 만들지 않는다');
  assert.equal((await putDoc(env, admin, 'memberships', id, {}, { deleted: true, expectedUpdatedAt: doc.updatedAt })).body.code, 'APPEND_ONLY');
  const partner = await makePartner(env, admin, '검증학원');
  assert.equal((await relationWrite(env, partner.token, 'memberships', id, raw, doc.updatedAt)).status, 401);
  assert.equal((await call(env, 'GET', '/api/docs', { token: partner.token })).status, 401);
  await putDoc(env, admin, 'leads', 'rel-lead', {}, { deleted: true });
  assert.equal((await relationWrite(env, staff.token, 'memberships', id, raw, doc.updatedAt)).body.code, 'INVALID', '삭제된 고객은 참조하지 않는다');
});

test('프로그램 활동 — 친구 리뷰만·서포터즈 별도, 확인자 서버 신원과 월 고정·PII·미래일', async () => {
  const env = envFor(), admin = await setupAdmin(env), staff = await makeStaff(env, admin, '확인 담당');
  await putDoc(env, admin, 'leads', 'rel-lead', lead());
  for (const program of ['friend', 'supporter']) assert.equal((await relationWrite(env, admin, 'memberships', 'rel-lead__' + program, membership(program))).status, 200);
  const raw = { membershipId: 'rel-lead__friend', month: '2025-02', date: '2025-02-02', kind: 'review', status: 'pending', evidence: '센터에서 원본 확인', by: 'forged' };
  assert.equal((await relationWrite(env, staff.token, 'programActivities', 'missing', { ...raw, membershipId: 'missing' })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'programActivities', 'a1', { ...raw, kind: 'referral' })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'programActivities', 'a1', { ...raw, evidence: '010-1111-2222' })).body.code, 'PII');
  assert.equal((await relationWrite(env, staff.token, 'programActivities', 'a1', { ...raw, date: '2025-02-30' })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'programActivities', 'a1', { ...raw, month: '9999-01', date: '9999-01-01', status: 'confirmed' })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'programActivities', 'a1', raw)).status, 200);
  let doc = await relationDoc(env, admin, 'programActivities', 'a1');
  assert.equal(doc.data.by, staff.id);
  assert.equal((await relationWrite(env, admin, 'programActivities', 'a1', { ...raw, month: '2025-03', date: '2025-03-02' }, doc.updatedAt)).body.code, 'IMMUTABLE');
  assert.equal((await relationWrite(env, admin, 'programActivities', 'a1', { ...raw, membershipId: 'rel-lead__supporter' }, doc.updatedAt)).body.code, 'IMMUTABLE');
  assert.equal((await relationWrite(env, admin, 'programActivities', 'a1', { ...raw, status: 'confirmed' }, doc.updatedAt)).status, 200);
  doc = await relationDoc(env, admin, 'programActivities', 'a1');
  assert.deepEqual([doc.data.by, doc.data.status], ['admin', 'confirmed'], '마지막 확인자를 서버가 기록한다');
  for (const kind of ['referral', 'brunch']) assert.equal((await relationWrite(env, staff.token, 'programActivities', kind, { ...raw, membershipId: 'rel-lead__supporter', kind })).status, 200);
  assert.equal((await relationDoc(env, admin, 'memberships', 'rel-lead__friend')).data.benefitState, 'unchecked', '활동 확인이 혜택을 자동 승인하지 않는다');
});

test('프로그램 검사 — 회차 누적·활동 수동 확인, 완료 보존과 친구 1회 동시 완료 차단', async () => {
  const env = envFor(), admin = await setupAdmin(env);
  await putDoc(env, admin, 'leads', 'rel-lead', lead());
  for (const program of ['friend', 'supporter']) await relationWrite(env, admin, 'memberships', 'rel-lead__' + program, membership(program));
  const support = programExam('rel-lead__supporter', { completedDate: '2025-03-31', activitiesChecked: true });
  assert.equal((await relationWrite(env, admin, 'programExams', 'e1', { ...support, activitiesChecked: false })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, admin, 'programExams', 'e1', { ...support, completedDate: '9999-01-01' })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, admin, 'programExams', 'e1', support)).status, 200, '활동 건수를 추정하지 않고 담당 확인을 저장한다');
  const first = await relationDoc(env, admin, 'programExams', 'e1');
  for (const patch of [{ completedDate: '' }, { completedDate: '2025-03-30' }, { cycleStart: '2025-01-02' }, { membershipId: 'rel-lead__friend' }]) {
    assert.equal((await relationWrite(env, admin, 'programExams', 'e1', { ...support, ...patch }, first.updatedAt)).body.code, 'IMMUTABLE');
  }
  assert.equal((await relationWrite(env, admin, 'programExams', 'e2', programExam('rel-lead__supporter', { cycleStart: '2025-04-01', cycleEnd: '2025-06-30', dueDate: '2025-06-30', completedDate: '2025-06-30', activitiesChecked: true }))).status, 200);
  assert.deepEqual((await relationDoc(env, admin, 'programExams', 'e1')).data, first.data, '다음 3개월 회차가 이전 회차를 덮지 않는다');
  const friend = programExam('rel-lead__friend', { completedDate: '2025-03-31' });
  const race = await raceWrites(env, 'programExams', ['friend-a', 'friend-b'], ['friend-a', 'friend-b'].map(id => () => relationWrite(env, admin, 'programExams', id, friend)));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  assert.equal(race.find(r => r.status === 409).body.code, 'DUPLICATE', '서로 다른 문서 id도 두 번 완료할 수 없다');
  assert.equal((await relationWrite(env, admin, 'programExams', 'friend-c', friend)).body.code, 'DUPLICATE');
  const docs = (await call(env, 'GET', '/api/docs', { token: admin })).body.docs;
  assert.equal(docs.filter(d => d.c === 'programExams' && d.data.membershipId === 'rel-lead__friend' && d.data.completedDate).length, 1);
  assert.equal(docs.filter(d => d.c === 'programExams' && d.data.membershipId === 'rel-lead__supporter').length, 2);
  assert.ok(docs.filter(d => d.c === 'memberships').every(d => d.data.status === 'active' && d.data.benefitState === 'unchecked'));
});

test('맘스쿨 — 검사 증거·보호자 확인·정원·중복 검증, 동시 참석 변경은 CAS로 보존', async () => {
  const env = envFor(), admin = await setupAdmin(env), staff = await makeStaff(env, admin, '모임 담당');
  for (let i = 0; i < 7; i++) await putDoc(env, admin, 'leads', 'g-lead-' + i, lead({ stage: i === 6 ? 'inquiry' : 'tested', consultedAt: '2025-01-01' }));
  const participant = i => ({ leadId: 'g-lead-' + i, status: 'invited', inspectionConfirmed: true });
  const raw = { topic: '아이 독서 이야기', date: '2025-05-01', time: '10:30', place: '센터', capacity: 4, participants: Array.from({ length: 6 }, (_, i) => participant(i)) };
  assert.equal((await relationWrite(env, staff.token, 'gatherings', 'g1', { ...raw, participants: [participant(6)] })).body.code, 'INVALID', '상담 완료만으로 검사 완료를 추정하지 않는다');
  assert.equal((await relationWrite(env, staff.token, 'gatherings', 'g1', { ...raw, participants: [{ ...participant(0), inspectionConfirmed: false }] })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'gatherings', 'g1', { ...raw, participants: [participant(0), participant(0)] })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'gatherings', 'g1', { ...raw, participants: [{ ...participant(0), nextContactDate: '2025-05-02' }] })).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'gatherings', 'g1', { ...raw, participants: [{ ...participant(0), note: '990101-1234567' }] })).body.code, 'PII');
  assert.equal((await relationWrite(env, staff.token, 'gatherings', 'g1', raw)).status, 200, '초대 후보는 정원을 넘을 수 있다');
  const doc = await relationDoc(env, admin, 'gatherings', 'g1');
  const full = { ...raw, participantsChecked: true, participants: raw.participants.map((p, i) => ({ ...p, status: i < 4 ? 'confirmed' : 'invited' })) };
  assert.equal((await relationWrite(env, staff.token, 'gatherings', 'g1', { ...full, participantsChecked: false }, doc.updatedAt)).body.code, 'INVALID');
  assert.equal((await relationWrite(env, staff.token, 'gatherings', 'g1', { ...full, participants: raw.participants.map(p => ({ ...p, status: 'confirmed' })) }, doc.updatedAt)).body.code, 'INVALID');
  const race = await raceWrites(env, 'gatherings', ['g1'], [full, { ...raw, note: '다른 직원 메모' }].map(data => () => relationWrite(env, staff.token, 'gatherings', 'g1', data, doc.updatedAt)));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  assert.equal(race.find(r => r.status === 409).body.code, 'STALE');
  const current = await relationDoc(env, admin, 'gatherings', 'g1');
  const completed = { ...full, status: 'completed', participants: full.participants.map((p, i) => ({ ...p, status: i < 2 ? 'attended' : 'absent' })) };
  assert.equal((await relationWrite(env, staff.token, 'gatherings', 'g1', completed, current.updatedAt)).status, 200, '결석으로 실제 참석이 4명 미만이어도 기록한다');
  assert.equal((await relationDoc(env, admin, 'gatherings', 'g1')).data.participants.length, 6, '결석 기록도 보존한다');
});

function syncingHubspot() {
  const hs = fakeHubspot(), contacts = new Map(), deals = new Map();
  let next = 8000;
  const object = (id, properties) => ({ id, properties: { ...properties, lastmodifieddate: String(Date.now()) } });
  hs.routes['POST /crm/v3/objects/contacts/search'] = c => {
    const first = c.body.filterGroups[0]?.filters[0];
    const results = ['lastmodifieddate', 'hs_object_id'].includes(first?.propertyName) ? [...contacts.values()] : [];
    return { total: results.length, results };
  };
  hs.routes['POST /crm/v3/objects/contacts/batch/read'] = c => ({ results: c.body.inputs.map(i => contacts.get(i.id)).filter(Boolean) });
  hs.routes['POST /crm/v3/objects/contacts'] = c => { const row = object(String(++next), c.body.properties); contacts.set(row.id, row); return row; };
  hs.routes['PATCH /crm/v3/objects/contacts/*'] = c => { const id = c.path.split('/').pop(), row = object(id, { ...contacts.get(id)?.properties, ...c.body.properties }); contacts.set(id, row); return row; };
  hs.routes['POST /crm/v3/objects/deals'] = c => { const row = { id: 'd' + (++next), properties: { ...c.body.properties, hs_lastmodifieddate: String(Date.now()) }, contactId: c.body.associations[0].to.id }; deals.set(row.id, row); return row; };
  hs.routes['PATCH /crm/v3/objects/deals/*'] = c => { const row = deals.get(c.path.split('/').pop()); row.properties = { ...row.properties, ...c.body.properties, hs_lastmodifieddate: String(Date.now()) }; return row; };
  hs.routes['POST /crm/v4/associations/contacts/deals/batch/read'] = c => ({ results: c.body.inputs.map(i => ({ from: { id: i.id }, to: [...deals.values()].filter(d => d.contactId === i.id).map(d => ({ toObjectId: d.id })) })) });
  hs.routes['POST /crm/v3/objects/deals/batch/read'] = c => ({ results: c.body.inputs.map(i => deals.get(i.id)).filter(Boolean) });
  return { hs, contacts, deals };
}
async function syncSetup() {
  const remote = syncingHubspot(), env = envFor(remote.hs), admin = await setupAdmin(env);
  await saveMapping(env, admin, remote.hs);
  return { ...remote, env, admin };
}
const syncCall = (env, token, body) => call(env, 'POST', '/api/hubspot/sync', { token, body });
async function storedLead(env, id) { return (await env.DB.prepare("SELECT data,updated_at FROM crm_documents WHERE collection='leads' AND id=?").bind(id).first()); }

test('빈 보호자 이름 저장·자동 반영은 HubSpot의 기존 성·이름을 지우지 않는다', async () => {
  const { env, admin, contacts, hs } = await syncSetup();
  contacts.set('guardian', { id: 'guardian', properties: { firstname: '가상보호', lastname: '김', wb_child_name: '가상학생', phone: '01000001234', lastmodifieddate: '1234' } });
  assert.equal((await syncCall(env, admin, { enabled: true, run: true })).body.ok, true);
  const row = await storedLead(env, 'hs_guardian');
  const saved = await putDoc(env, admin, 'leads', 'hs_guardian', { ...JSON.parse(row.data), name: ' ', phone: '010-0000-5678' }, { expectedUpdatedAt: row.updated_at });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(JSON.parse((await storedLead(env, 'hs_guardian')).data).name, '');
  assert.equal((await runHubspotSync(env)).ok, true);
  const updated = contacts.get('guardian').properties;
  assert.deepEqual([updated.firstname, updated.lastname, updated.phone], ['가상보호', '김', '010-0000-5678']);
  const patches = hs.calls.filter(c => c.method === 'PATCH' && c.path === '/crm/v3/objects/contacts/guardian');
  assert.equal(patches.length, 1);
  assert.equal(Object.hasOwn(patches[0].body.properties, 'firstname'), false);
  assert.equal(Object.hasOwn(patches[0].body.properties, 'lastname'), false);
  assert.equal((await runHubspotSync(env)).ok, true, '다음 가져오기도 충돌 없이 진행');
  assert.equal(JSON.parse((await storedLead(env, 'hs_guardian')).data).name, '김가상보호', '원격 실제 이름은 다시 조회할 수 있다');
});

test('이름 없는 기존 HubSpot 연락처는 가져오되 직원 저장에는 학생 이름 보완이 필요하다', async () => {
  const { env, admin, contacts, hs } = await syncSetup();
  contacts.set('incomplete', { id: 'incomplete', properties: { email: 'sample@example.test', lastmodifieddate: '1234' } });
  assert.equal((await syncCall(env, admin, { enabled: true, run: true })).body.ok, true);
  const row = await storedLead(env, 'hs_incomplete'), data = JSON.parse(row.data);
  assert.equal(data.name, '');
  assert.equal(data.child.name, '');
  const rejected = await putDoc(env, admin, 'leads', 'hs_incomplete', { ...data, memo: '수정', allowMissingChildName: true }, { expectedUpdatedAt: row.updated_at });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, '학생 이름을 입력해 주세요');
  assert.deepEqual(await storedLead(env, 'hs_incomplete'), row);
  const completed = await putDoc(env, admin, 'leads', 'hs_incomplete', { ...data, child: { ...data.child, name: '가상학생' } }, { expectedUpdatedAt: row.updated_at });
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.equal(JSON.parse((await storedLead(env, 'hs_incomplete')).data).name, '');
  assert.equal((await runHubspotSync(env)).ok, true);
  const patches = hs.calls.filter(c => c.method === 'PATCH' && c.path === '/crm/v3/objects/contacts/incomplete');
  for (const patch of patches) {
    assert.equal(Object.hasOwn(patch.body.properties, 'firstname'), false);
    assert.equal(Object.hasOwn(patch.body.properties, 'lastname'), false);
  }
});

test('자동 동기화 설정 — 관리자·토큰·완전 매핑, 새 변경 자동 승인과 기존 대기 보존, 필수 고객 버전', async () => {
  const { env, admin, hs } = await syncSetup(), staff = await makeStaff(env, admin, '가상직원');
  assert.equal((await syncCall(env, staff.token, { enabled: true })).status, 403);
  assert.equal((await syncCall(env, admin, { enabled: 'true' })).status, 400);
  const noToken = envFor(), a = await setupAdmin(noToken);
  assert.equal((await syncCall(noToken, a, { enabled: true })).body.code, 'HUBSPOT_NO_TOKEN');
  await putDoc(env, admin, 'leads', 'old', lead());
  const pending = (await queue(env, admin)).counts.pending;
  const enabled = await syncCall(env, admin, { enabled: true });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.automation.enabled, true);
  assert.equal(enabled.body.automation.intervalMinutes, 15);
  assert.equal((await queue(env, admin)).counts.pending, pending);
  assert.equal((await putDoc(env, admin, 'leads', 'new', lead())).body.code, 'INVALID');
  assert.equal((await putDoc(env, admin, 'leads', 'new', lead(), { expectedUpdatedAt: 0 })).status, 200);
  const next = await storedLead(env, 'new');
  assert.equal((await putDoc(env, admin, 'leads', 'new', { ...JSON.parse(next.data), stage: 'contacted' }, { expectedUpdatedAt: next.updated_at })).status, 200);
  const q = await queue(env, admin, '?leadId=new');
  assert.ok(q.items.every(r => r.status === 'approved'));
  assert.equal((await putDoc(env, admin, 'leads', 'new', lead(), { expectedUpdatedAt: 0 })).body.code, 'STALE');
  const settings = JSON.parse((await env.DB.prepare("SELECT data FROM crm_documents WHERE collection='settings' AND id='main'").first()).data);
  await putDoc(env, admin, 'settings', 'main', { ...settings, hubspot: { ...settings.hubspot, autoSync: false } });
  assert.equal((await call(env, 'GET', '/api/hubspot/status', { token: admin })).body.automation.enabled, true, '일반 설정 저장으로 모드를 몰래 바꾸지 않는다');
  hs.routes['GET /crm/v3/pipelines/deals'] = () => ({ results: [] });
  assert.equal((await syncCall(env, admin, { enabled: true })).body.code, 'UNMAPPED');
  assert.equal((await syncCall(env, admin, { enabled: false })).body.automation.enabled, false);
});

test('자동 동기화 상태 — 센터앱 관리 대기는 별도 집계하고 일반 대기·실패는 계속 오류로 남긴다', async () => {
  const { env, admin, hs } = await syncSetup();
  await putDoc(env, admin, 'leads', 'portal-held', lead());
  const linked = await call(env, 'POST', '/api/portal/link', { token: admin, body: { leadId: 'portal-held', familyId: '101', expectedUpdatedAt: 0 } });
  assert.equal(linked.status, 200);
  const before = (await queue(env, admin, '?leadId=portal-held')).items;
  assert.equal(before.length, 2);
  assert.ok(before.every(i => i.status === 'pending'));
  await syncCall(env, admin, { enabled: true });
  const first = await runHubspotSync(env);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.automation.error, '');
  assert.ok(first.automation.lastSuccessAt > 0);
  assert.equal(first.automation.lastResult.push.portalHeld, 2);
  const queueState = items => items.map(({ preview, version, ...item }) => item);
  assert.deepEqual(queueState((await queue(env, admin, '?leadId=portal-held')).items), queueState(before), '센터 관리 대기를 승인·반려·수정하지 않는다');
  assert.equal(hs.calls.filter(c => ['POST', 'PATCH', 'DELETE'].includes(c.method) && /\/objects\/(contacts|deals|notes)(\/[^/]+)?$/.test(c.path)).length, 0, '센터 고객 원본에 쓰지 않는다');

  env.DB.database.prepare("UPDATE crm_sync_queue SET status='failed',error='UNCERTAIN: 외부 반영 결과 확인 필요' WHERE id=?").run(before[0].id);
  const failed = await runHubspotSync(env);
  assert.equal(failed.ok, false);
  assert.ok(failed.automation.error);
  assert.equal(failed.automation.lastSuccessAt, first.automation.lastSuccessAt);
  assert.equal(failed.automation.lastResult.push.portalHeld, 1, '실패·미확정을 센터 관리 대기 안에 숨기지 않는다');
  env.DB.database.prepare("UPDATE crm_sync_queue SET status='pending',error=NULL WHERE id=?").run(before[0].id);

  await syncCall(env, admin, { enabled: false });
  await putDoc(env, admin, 'leads', 'ordinary-held', lead());
  await syncCall(env, admin, { enabled: true });
  const ordinary = await runHubspotSync(env);
  assert.equal(ordinary.ok, false);
  assert.ok(ordinary.automation.error);
  assert.equal(ordinary.automation.lastSuccessAt, first.automation.lastSuccessAt);
  assert.equal(ordinary.automation.lastResult.push.portalHeld, 2);
  assert.equal((await queue(env, admin)).counts.pending, 4, '일반 승인 대기도 자동 승인하지 않는다');
});

test('자동 양방향 — 연락처·딜 단계 가져오기, 로컬 수정 전송, 딜만 수정해도 순환 읽기, 노트 단방향', async () => {
  const { env, admin, contacts, deals, hs } = await syncSetup();
  contacts.set('920', { id: '920', properties: { firstname: '가상보호자', wb_child_name: '가상학생', phone: '01000009020', wb_source_channel: '맘카페', wb_credit_balance: '15000', wb_partner: '외부파트너', lastmodifieddate: '1234' } });
  deals.set('d920', { id: 'd920', contactId: '920', properties: { pipeline: 'default', dealstage: 'appointmentscheduled', hs_lastmodifieddate: '1234' } });
  assert.equal((await syncCall(env, admin, { enabled: true, run: true })).body.ok, true);
  let stored = await storedLead(env, 'hs_920'), data = JSON.parse(stored.data);
  assert.ok(data.hubspot.contactFingerprint && data.hubspot.dealsFingerprint);
  assert.equal(data.stage, 'inquiry');
  await putDoc(env, admin, 'leads', 'hs_920', { ...data, name: '수정된보호자', stage: 'contacted' }, { expectedUpdatedAt: stored.updated_at });
  await putDoc(env, admin, 'activities', 'sync_note', { leadId: 'hs_920', type: 'note', text: '가상 상담 내용' });
  const pushed = await runHubspotSync(env);
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.equal(contacts.get('920').properties.firstname, '수정된보호자');
  assert.equal(contacts.get('920').properties.wb_credit_balance, '15000');
  assert.equal(contacts.get('920').properties.wb_partner, '외부파트너');
  assert.equal(deals.get('d920').properties.dealstage, 'qualifiedtobuy');
  assert.equal(pushed.automation.lastResult.push.remaining, 1, '두 건 처리 뒤 노트는 다음 실행으로 넘긴다');
  assert.equal((await runHubspotSync(env)).ok, true);
  assert.equal(hs.calls.filter(c => c.path === '/crm/v3/objects/notes').length, 1);
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 0, results: [] });
  deals.get('d920').properties.dealstage = 'presentationscheduled';
  deals.get('d920').properties.hs_lastmodifieddate = '9999';
  assert.equal((await runHubspotSync(env)).ok, true);
  data = JSON.parse((await storedLead(env, 'hs_920')).data);
  assert.equal(data.stage, 'booked');
  assert.equal(hs.calls.filter(c => c.path === '/crm/v3/objects/notes').length, 1, '노트는 반복 전송되지 않는다');
});

test('연락처 생성 뒤 수정 시각만 바뀌어도 같은 실행의 딜 생성을 막지 않는다', async () => {
  const { env, admin, contacts, deals, hs } = await syncSetup();
  await syncCall(env, admin, { enabled: true });
  await putDoc(env, admin, 'leads', 'metadata-new', lead(), { expectedUpdatedAt: 0 });
  const read = hs.routes['POST /crm/v3/objects/contacts/batch/read'];
  let reads = 0;
  hs.routes['POST /crm/v3/objects/contacts/batch/read'] = c => {
    if (++reads === 2) contacts.get(c.body.inputs[0].id).properties.lastmodifieddate = '9999999999999';
    return read(c);
  };
  const pushed = await flushQueue(env, 2);
  assert.deepEqual([pushed.done, pushed.failed], [2, 0]);
  assert.equal(contacts.size, 1);
  assert.equal(deals.size, 1);
});

test('원격 수정 시각만 바뀌면 연락처·딜 전송을 허용하고 실제 원격 내용 변경은 계속 막는다', async () => {
  const { env, admin, contacts, deals } = await syncSetup();
  contacts.set('metadata', { id: 'metadata', properties: { firstname: '가상기준', wb_child_name: '가상학생', lastmodifieddate: '1234' } });
  deals.set('dmetadata', { id: 'dmetadata', contactId: 'metadata', properties: { pipeline: 'default', dealstage: 'appointmentscheduled', hs_lastmodifieddate: '1234' } });
  await syncCall(env, admin, { enabled: true, run: true });
  const stored = await storedLead(env, 'hs_metadata');
  await putDoc(env, admin, 'leads', 'hs_metadata', { ...JSON.parse(stored.data), name: '앱에서수정', stage: 'contacted' }, { expectedUpdatedAt: stored.updated_at });
  contacts.get('metadata').properties.lastmodifieddate = '5678';
  deals.get('dmetadata').properties.hs_lastmodifieddate = '5678';
  const pushed = await runHubspotSync(env);
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.equal(pushed.automation.lastResult.push.done, 2);
  assert.equal(contacts.get('metadata').properties.firstname, '앱에서수정');
  assert.equal(deals.get('dmetadata').properties.dealstage, 'qualifiedtobuy');
  const latest = await storedLead(env, 'hs_metadata');
  await putDoc(env, admin, 'leads', 'hs_metadata', { ...JSON.parse(latest.data), name: '앱에서다시수정' }, { expectedUpdatedAt: latest.updated_at });
  contacts.get('metadata').properties.firstname = '허브스팟에서수정';
  assert.equal((await runHubspotSync(env)).ok, false);
  assert.match((await queue(env, admin, '?status=failed')).items[0].error, /^REMOTE_CONFLICT/);
  assert.equal(contacts.get('metadata').properties.firstname, '허브스팟에서수정');
});

test('기존 v1 비교 기준은 그대로 검증한 뒤 정상 전송 후에만 v2로 갱신한다', async () => {
  const { env, admin, contacts } = await syncSetup();
  contacts.set('legacyfp', { id: 'legacyfp', properties: { firstname: '이전기준', wb_child_name: '가상학생', lastmodifieddate: '1234' } });
  await syncCall(env, admin, { enabled: true, run: true });
  const stored = await storedLead(env, 'hs_legacyfp'), data = JSON.parse(stored.data);
  delete data.hubspot.fingerprintVersion;
  data.hubspot.contactFingerprint = await sha256Hex('{"firstname":"이전기준","lastmodifieddate":"1234","wb_child_name":"가상학생"}');
  data.hubspot.dealsFingerprint = await sha256Hex('[]');
  env.DB.database.prepare("UPDATE crm_documents SET data=? WHERE collection='leads' AND id='hs_legacyfp'").run(JSON.stringify(data));
  await putDoc(env, admin, 'leads', 'hs_legacyfp', { ...data, name: '정상수정' }, { expectedUpdatedAt: stored.updated_at });
  assert.equal((await flushQueue(env, 2)).done, 1);
  assert.equal(contacts.get('legacyfp').properties.firstname, '정상수정');
  assert.equal(JSON.parse((await storedLead(env, 'hs_legacyfp')).data).hubspot.fingerprintVersion, 2);
});

test('양쪽 동시 수정은 실패 보류하며 확인 후 취소로만 가져오기 재개, 원격 오류 PII 없음', async () => {
  const { env, admin, contacts, hs } = await syncSetup();
  contacts.set('921', { id: '921', properties: { firstname: '가상보호자', wb_child_name: '가상학생', lastmodifieddate: '1234' } });
  await syncCall(env, admin, { enabled: true, run: true });
  const stored = await storedLead(env, 'hs_921');
  await putDoc(env, admin, 'leads', 'hs_921', { ...JSON.parse(stored.data), name: '로컬수정' }, { expectedUpdatedAt: stored.updated_at });
  contacts.get('921').properties.firstname = '원격수정';
  const before = hs.calls.length;
  const result = await runHubspotSync(env);
  assert.equal(result.ok, false);
  const failed = (await queue(env, admin, '?status=failed')).items;
  assert.equal(failed.length, 1); assert.match(failed[0].error, /^REMOTE_CONFLICT/);
  assert.ok(!hs.calls.slice(before).some(c => c.method === 'PATCH'));
  assert.equal(JSON.parse((await storedLead(env, 'hs_921')).data).name, '로컬수정');
  assert.equal((await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'reject', ids: [failed[0].id] } })).body.code, 'REVIEW_REQUIRED');
  assert.equal((await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'reject', ids: [failed[0].id], reviewed: true } })).body.changed, 1);
  assert.equal((await runHubspotSync(env)).ok, true);
  assert.equal(JSON.parse((await storedLead(env, 'hs_921')).data).name, '원격수정');
  hs.routes['GET /account-info/v3/details'] = () => new Response(JSON.stringify({ message: '개인정보 010-1234-5678 user@example.test' }), { status: 500 });
  assert.ok(!JSON.stringify((await call(env, 'GET', '/api/hubspot/status', { token: admin })).body).includes('user@example'));
});

test('미확정 POST는 자동 재전송·수동 retry 금지, 전송 중 편집 및 동시 실행 보호', async () => {
  const { env, admin, hs } = await syncSetup();
  await syncCall(env, admin, { enabled: true });
  await putDoc(env, admin, 'leads', 'uncertain', lead(), { expectedUpdatedAt: 0 });
  let sends = 0;
  hs.routes['POST /crm/v3/objects/contacts'] = async () => {
    sends++;
    assert.equal((await runHubspotSync(env)).code, 'SYNC_BUSY');
    const row = await storedLead(env, 'uncertain');
    assert.equal((await putDoc(env, admin, 'leads', 'uncertain', lead({ name: '경합변경' }), { expectedUpdatedAt: row.updated_at })).body.code, 'SYNC_BUSY');
    throw new Error('응답 유실');
  };
  await runHubspotSync(env);
  const failed = (await queue(env, admin, '?status=failed')).items[0];
  assert.match(failed.error, /^UNCERTAIN/);
  assert.equal((await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'retry', ids: [failed.id] } })).body.code, 'UNCERTAIN');
  await runHubspotSync(env); await flushQueue(env, 20);
  assert.equal(sends, 1);
  assert.equal((await queue(env, admin, '?leadId=uncertain')).counts.approved, 1, '연락처 미확정 뒤 딜도 보류');
});

test('신규 생성 자동 전송과 외부 기준 없는 기존 연결 보호, 고정 창/겹침 및 failed pull 보호', async () => {
  const { env, admin, contacts, hs } = await syncSetup();
  await syncCall(env, admin, { enabled: true });
  await putDoc(env, admin, 'leads', 'fresh', lead(), { expectedUpdatedAt: 0 });
  assert.equal((await runHubspotSync(env)).ok, true);
  assert.equal(contacts.size, 1);
  const fresh = JSON.parse((await storedLead(env, 'fresh')).data);
  assert.ok(fresh.hubspot.contactFingerprint && fresh.hubspot.deals.inspection.dealId);
  const cursor = JSON.parse((await env.DB.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").first()).value);
  await runHubspotSync(env);
  const search = hs.calls.filter(c => c.path.endsWith('/contacts/search')).at(-1).body;
  assert.equal(search.filterGroups[0].filters[0].value, String(cursor.since - 300000));
  assert.ok(search.filterGroups[0].filters.some(f => f.operator === 'LTE'));
  await putDoc(env, admin, 'leads', 'legacy', lead({ phone: '010-0000-3333' }), { expectedUpdatedAt: 0 });
  env.DB.database.prepare("UPDATE crm_documents SET data=json_set(data,'$.hubspot.contactId','legacyRemote') WHERE collection='leads' AND id='legacy'").run();
  contacts.set('legacyRemote', { id: 'legacyRemote', properties: { firstname: '레거시원격', wb_crm_lead_id: 'legacy' } });
  await runHubspotSync(env);
  const failed = (await queue(env, admin, '?leadId=legacy&status=failed')).items;
  assert.equal(failed.length, 1); assert.match(failed[0].error, /^REMOTE_BASELINE/);
  assert.equal(JSON.parse((await storedLead(env, 'legacy')).data).name, '보호자A');
});

test('노트 생성 성공 뒤 상태 재조회 429도 미확정 보류하여 중복 노트를 만들지 않는다', async () => {
  const { env, admin, contacts, hs } = await syncSetup();
  contacts.set('930', { id: '930', properties: { firstname: '가상보호자', lastmodifieddate: '1234' } });
  await syncCall(env, admin, { enabled: true, run: true });
  await putDoc(env, admin, 'activities', 'once_note', { leadId: 'hs_930', type: 'note', text: '한 번만 전송' });
  let sends = 0;
  const readContacts = hs.routes['POST /crm/v3/objects/contacts/batch/read'];
  hs.routes['POST /crm/v3/objects/notes'] = () => {
    sends++;
    hs.routes['POST /crm/v3/objects/contacts/batch/read'] = () => new Response('{}', { status: 429 });
    return { id: 'confirmed_note' };
  };
  await runHubspotSync(env);
  const failed = (await queue(env, admin, '?status=failed')).items[0];
  assert.match(failed.error, /^UNCERTAIN/);
  hs.routes['POST /crm/v3/objects/contacts/batch/read'] = readContacts;
  await runHubspotSync(env);
  assert.equal(sends, 1);
});

test('전체25·변경분10·연결 재조회20·재시도10·전송2로 제한하고 paid D1 호출 예산 안에서 이어간다', async t => {
  const { env, admin, contacts, hs } = await syncSetup();
  const remoteRows = Array.from({ length: 120 }, (_, index) => ({ id: String(10000 + index), properties: { firstname: '가상가족' + index, wb_child_name: '가상학생', lastmodifieddate: '1234' } }));
  remoteRows.forEach(row => contacts.set(row.id, row));
  hs.routes['POST /crm/v3/objects/contacts/search'] = c => {
    const offset = Number(c.body.after) || 0, limit = c.body.limit, results = remoteRows.slice(offset, offset + limit);
    return { total: remoteRows.length, results, ...(offset + results.length < remoteRows.length ? { paging: { next: { after: String(offset + results.length) } } } : {}) };
  };
  await syncCall(env, admin, { enabled: true });
  env.DB.queries = 0;
  let result = await runHubspotSync(env), used = env.DB.queries;
  assert.equal(result.automation.lastResult.pull.created, 25);
  assert.equal(result.automation.lastResult.pull.more, true);
  assert.ok(used < 1000, '첫 작업 D1 요청: ' + used); t.diagnostic('첫 작업 D1 요청 ' + used);
  const firstCursor = JSON.parse((await env.DB.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").first()).value);
  for (let i = 0; i < 5; i++) { const row = await storedLead(env, 'hs_' + (10000 + i)); await putDoc(env, admin, 'leads', 'hs_' + (10000 + i), { ...JSON.parse(row.data), name: '가상수정' + i }, { expectedUpdatedAt: row.updated_at }); }
  env.DB.database.prepare("UPDATE crm_kv SET value=json_set(value,'$.retry',json(?)) WHERE key='hs:pull'").run(JSON.stringify(remoteRows.slice(90, 100).map(r => r.id)));
  env.DB.queries = 0;
  result = await runHubspotSync(env); used = env.DB.queries;
  assert.ok(used < 1000, '계속 가져오기+전송 D1 요청: ' + used); t.diagnostic('계속 가져오기+재조회+재시도+전송 D1 요청 ' + used);
  assert.equal(result.automation.lastResult.push.done, 2);
  const secondCursor = JSON.parse((await env.DB.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").first()).value);
  assert.equal(secondCursor.windowSince, firstCursor.windowSince);
  assert.equal(secondCursor.windowUntil, firstCursor.windowUntil);
  assert.equal(secondCursor.after, '50');
  assert.ok(hs.calls.filter(c => c.path.endsWith('/contacts/search')).every(c => c.body.limit <= 10));
  while (JSON.parse((await env.DB.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").first()).value).after) await runHubspotSync(env);
  env.DB.database.prepare("UPDATE crm_kv SET value=json_set(value,'$.retry',json(?),'$.linkedAfter','10000') WHERE key='hs:pull'").run(JSON.stringify(remoteRows.slice(90, 100).map(r => r.id)));
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 0, results: [] });
  const callsBefore = hs.calls.length;
  await runHubspotSync(env);
  const read = hs.calls.slice(callsBefore).find(c => c.path === '/crm/v3/objects/contacts/batch/read');
  assert.equal(read.body.inputs.length, 30, '연결 재조회 20개와 재시도 10개');
});

test('전체 가져오기는 중복 순환 조회를 미루고 커서·재시도를 보존한 뒤 변경분에서 재개한다', async () => {
  const { env, admin, hs, contacts } = await syncSetup();
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: String(2000 + i), properties: { firstname: '가상가족' + i, lastmodifieddate: '1234' } }));
  rows.forEach(row => contacts.set(row.id, row));
  contacts.set('9999', { id: '9999', properties: { firstname: '다음변경분재시도', lastmodifieddate: '1234' } });
  const list = (c, u) => {
    const after = u.searchParams.get('after') || '', subset = rows.filter(row => row.id > after), results = subset.slice(0, Number(u.searchParams.get('limit')));
    return { results, ...(subset.length > results.length ? { paging: { next: { after: results.at(-1).id } } } : {}) };
  };
  hs.routes['GET /crm/v3/objects/contacts'] = list;
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 0, results: [] });
  const pull = body => call(env, 'POST', '/api/hubspot/pull', { token: admin, body });
  const storedCursor = () => env.DB.database.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").get().value;
  const first = await pull({ full: true });
  assert.deepEqual([first.body.created, first.body.more, first.body.cursor.after], [25, true, '2024']);
  env.DB.database.prepare("UPDATE crm_kv SET value=json_set(value,'$.linkedAfter','2005','$.retry',json(?)) WHERE key='hs:pull'").run(JSON.stringify(['2028', '9999']));
  const original = storedCursor(), callsBefore = hs.calls.length;
  hs.routes['GET /crm/v3/objects/contacts'] = () => new Response('{}', { status: 500 });
  const failed = await pull({});
  assert.equal(failed.status, 502);
  assert.equal(storedCursor(), original, '실패한 페이지는 전체·순환·재시도 커서를 앞당기지 않는다');
  hs.routes['GET /crm/v3/objects/contacts'] = list;
  const completed = await pull({});
  assert.deepEqual([completed.body.created, completed.body.seen, completed.body.more], [5, 5, false]);
  assert.equal(hs.calls.slice(callsBefore).filter(c => c.path === '/crm/v3/objects/contacts/batch/read').length, 0, '전체 이어받기에서는 연결 고객·재시도 별도 읽기가 없다');
  const fullCursor = JSON.parse(storedCursor());
  assert.equal(fullCursor.linkedAfter, '2005');
  assert.deepEqual(fullCursor.retry, ['9999'], '전체 목록에서 처리한 재시도만 해제한다');
  assert.ok(fullCursor.lastFullAt > 0);
  assert.equal(fullCursor.fullRun, false);
  const callsAtResume = hs.calls.length;
  const resumed = await pull({});
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.created, 1);
  const batchIds = hs.calls.slice(callsAtResume).find(c => c.path === '/crm/v3/objects/contacts/batch/read').body.inputs.map(i => i.id);
  assert.equal(batchIds.length, 21, '재시도 1건과 저장 위치 다음의 연결 고객 20건');
  assert.ok(batchIds.includes('9999') && batchIds.includes('2006') && batchIds.includes('2025') && !batchIds.includes('2000'));
  assert.deepEqual(resumed.body.cursor.retry, []);
  assert.equal(resumed.body.cursor.linkedAfter, '2025');
});

test('페이지 중간 선점 만료 뒤 같은 페이지를 재처리해 저장된 고객은 보존하고 커서만 정상 진행한다', async () => {
  const { env, admin, hs } = await syncSetup();
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: String(3000 + i), properties: { firstname: '가상복구' + i, lastmodifieddate: '1234' } }));
  hs.routes['GET /crm/v3/objects/contacts'] = (c, u) => {
    const remaining = rows.filter(r => r.id > (u.searchParams.get('after') || '')), results = remaining.slice(0, Number(u.searchParams.get('limit')));
    return { results, ...(remaining.length > results.length ? { paging: { next: { after: results.at(-1).id } } } : {}) };
  };
  const pull = body => call(env, 'POST', '/api/hubspot/pull', { token: admin, body });
  assert.equal((await pull({ full: true })).body.created, 25);
  const previousCursor = env.DB.database.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").get().value;
  const prepare = env.DB.prepare.bind(env.DB);
  let saved = 0;
  env.DB.prepare = sql => {
    const statement = prepare(sql);
    if (sql.startsWith("INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted) SELECT 'leads'")) {
      const run = statement.run.bind(statement);
      statement.run = async () => {
        const result = await run();
        if (result.meta.changes && ++saved === 3) env.DB.database.prepare("DELETE FROM crm_hs_inflight WHERE lead_id='$hubspot-sync'").run();
        return result;
      };
    }
    return statement;
  };
  const partial = await pull({});
  env.DB.prepare = prepare;
  assert.deepEqual([partial.status, partial.body.code], [502, 'SYNC_BUSY']);
  assert.equal(saved, 3);
  assert.equal(env.DB.database.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").get().value, previousCursor);
  assert.equal(env.DB.database.prepare("SELECT COUNT(*) AS n FROM crm_documents WHERE collection='leads'").get().n, 28);
  const preserved = await storedLead(env, 'hs_3025');
  const resumed = await pull({});
  assert.deepEqual([resumed.body.seen, resumed.body.unchanged, resumed.body.created, resumed.body.updated], [25, 3, 22, 0]);
  assert.equal(resumed.body.cursor.after, '3049');
  assert.equal((await storedLead(env, 'hs_3025')).updated_at, preserved.updated_at);
  assert.equal(env.DB.database.prepare("SELECT COUNT(*) AS n FROM crm_documents WHERE collection='leads'").get().n, 50);
  assert.equal(env.DB.database.prepare('SELECT COUNT(*) AS n FROM crm_hs_links').get().n, 50);
  const completed = await pull({});
  assert.deepEqual([completed.body.created, completed.body.more, completed.body.cursor.after], [10, false, '']);
});

test('가져오기 병렬 저장은 최대 3명이며 실패한 묶음의 진행 중 저장을 마친 뒤 선점을 해제한다', async () => {
  const { env, admin, hs } = await syncSetup();
  const rows = Array.from({ length: 9 }, (_, i) => ({ id: String(4000 + i), properties: { firstname: '가상병렬' + i, lastmodifieddate: '1234' } }));
  hs.routes['GET /crm/v3/objects/contacts'] = () => ({ results: rows });
  const originalCursor = JSON.stringify({ since: 1, after: '', retry: [], linkedAfter: '3999' });
  env.DB.database.prepare("INSERT INTO crm_kv(key,value,updated_at) VALUES('hs:pull',?,1)").run(originalCursor);
  const prepare = env.DB.prepare.bind(env.DB), active = new Set(), attempted = [];
  let maximum = 0, drained = false;
  env.DB.prepare = sql => {
    const statement = prepare(sql), run = statement.run.bind(statement);
    statement.run = async () => {
      const id = statement.args[0];
      if (sql.startsWith("INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted) SELECT 'leads'")) {
        attempted.push(id);
        if (id === 'hs_4001') throw new Error('synthetic D1 failure');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      if (sql.startsWith('DELETE FROM crm_hs_inflight') && id === '$hubspot-sync') { assert.equal(active.size, 0, '모든 진행 중 고객 선점을 해제한 뒤 전역 선점을 푼다'); drained = true; }
      const result = await run();
      if (sql.startsWith('INSERT INTO crm_hs_inflight') && id !== '$hubspot-sync' && result.meta.changes) { active.add(id); maximum = Math.max(maximum, active.size); }
      if (sql.startsWith('DELETE FROM crm_hs_inflight')) active.delete(id);
      return result;
    };
    return statement;
  };
  const failed = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: { full: true } });
  env.DB.prepare = prepare;
  assert.equal(failed.status, 502);
  assert.equal(maximum, 3);
  assert.equal(drained, true);
  assert.deepEqual(attempted.sort(), ['hs_4000', 'hs_4001', 'hs_4002'], '실패 뒤 다음 묶음을 시작하지 않는다');
  assert.equal(env.DB.database.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").get().value, originalCursor);
  assert.equal(env.DB.database.prepare("SELECT COUNT(*) AS n FROM crm_documents WHERE collection='leads'").get().n, 2);
  const recovered = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: { full: true } });
  assert.deepEqual([recovered.body.created, recovered.body.unchanged, recovered.body.more], [7, 2, false]);
  assert.equal(env.DB.database.prepare("SELECT COUNT(*) AS n FROM crm_documents WHERE collection='leads'").get().n, 9);
});

test('병렬로 같은 로컬 고객을 주장한 두 HubSpot 연락처는 고객별 선점으로 가로채지 않는다', async () => {
  const { env, admin, hs } = await syncSetup();
  await putDoc(env, admin, 'leads', 'shared-local', lead());
  env.DB.database.prepare("DELETE FROM crm_sync_queue WHERE lead_id='shared-local'").run();
  hs.routes['GET /crm/v3/objects/contacts'] = () => ({ results: ['5000', '5001'].map(id => ({ id, properties: { firstname: '가상중복', wb_crm_lead_id: 'shared-local', lastmodifieddate: '1234' } })) });
  const result = await call(env, 'POST', '/api/hubspot/pull', { token: admin, body: { full: true } });
  assert.equal(result.status, 200);
  assert.deepEqual([result.body.updated, result.body.conflicts, result.body.retry], [1, 1, 1]);
  const links = env.DB.database.prepare("SELECT contact_id FROM crm_hs_links WHERE lead_id='shared-local'").all();
  assert.equal(links.length, 1);
  assert.equal(JSON.parse((await storedLead(env, 'shared-local')).data).hubspot.contactId, links[0].contact_id);
  assert.notEqual(result.body.cursor.retry[0], links[0].contact_id);
  assert.equal(env.DB.database.prepare("SELECT COUNT(*) AS n FROM crm_documents WHERE collection='leads'").get().n, 1);
});

test('전체 보정은 기본 목록 커서를 유지해 완주하고 24시간 뒤 검색 누락 연락처도 다시 발견한다', async () => {
  const { env, admin, hs, contacts } = await syncSetup();
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: String(2000 + i), properties: { firstname: '보정가족' + i, lastmodifieddate: '1234' } }));
  rows.forEach(r => contacts.set(r.id, r));
  hs.routes['GET /crm/v3/objects/contacts'] = (c, u) => {
    const after = u.searchParams.get('after') || '', subset = rows.filter(r => r.id > after), results = subset.slice(0, Number(u.searchParams.get('limit')));
    return { results, ...(subset.length > results.length ? { paging: { next: { after: results.at(-1).id } } } : {}) };
  };
  hs.routes['POST /crm/v3/objects/contacts/search'] = () => ({ total: 0, results: [] });
  await syncCall(env, admin, { enabled: true });
  await runHubspotSync(env);
  let cursor = JSON.parse((await env.DB.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").first()).value);
  assert.equal(cursor.fullRun, true); assert.equal(cursor.after, '2024'); assert.equal(cursor.lastFullAt, 0);
  await runHubspotSync(env);
  cursor = JSON.parse((await env.DB.prepare("SELECT value FROM crm_kv WHERE key='hs:pull'").first()).value);
  assert.equal(cursor.fullRun, false); assert.equal(cursor.after, ''); assert.ok(cursor.lastFullAt > 0);
  const before = (await storedLead(env, 'hs_2000')).updated_at;
  await runHubspotSync(env);
  assert.equal((await storedLead(env, 'hs_2000')).updated_at, before, '변경 없는 순환 조회는 문서 버전을 바꾸지 않는다');
  const late = { id: '2030', properties: { firstname: '검색에늦은가족', lastmodifieddate: '1234' } };
  rows.push(late); contacts.set(late.id, late);
  env.DB.database.prepare("UPDATE crm_kv SET value=json_set(value,'$.lastFullAt',1) WHERE key='hs:pull'").run();
  await runHubspotSync(env); await runHubspotSync(env);
  assert.ok(await storedLead(env, 'hs_2030'));
  assert.ok(hs.calls.filter(c => c.method === 'GET' && c.path === '/crm/v3/objects/contacts').length >= 4);
});

test('2차 검수 — 문길 변경 뒤 실패 재시도는 전송 대신 다시 검토한다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env), key = await mungilKey(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'retry-mungil', lead({ phone: booking().phone, child: { name: booking().childName } }));
  const approve = async () => {
    const { items } = await queue(env, admin, '?status=pending');
    return call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'approveAll', items: items.map(({ id, version }) => ({ id, version })) } });
  };
  await approve();
  const create = hs.routes['POST /crm/v3/objects/contacts'];
  hs.routes['POST /crm/v3/objects/contacts'] = () => new Response('{}', { status: 400 });
  assert.equal((await flushQueue(env, 5)).failed, 1);
  const [failed] = (await queue(env, admin, '?status=failed')).items;
  const retry = () => call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'retry', ids: [failed.id] } });
  const snapshot = () => env.DB.prepare("SELECT payload -> '$._approval' AS snapshot FROM crm_sync_queue WHERE id=?").bind(failed.id).first();
  const original = await snapshot();
  assert.equal((await retry()).body.changed, 1);
  assert.deepEqual(await snapshot(), original);
  assert.equal((await flushQueue(env, 5)).failed, 1);
  assert.equal((await intake(env, key)).body.leadId, 'retry-mungil');
  hs.routes['POST /crm/v3/objects/contacts'] = create;
  assert.equal((await retry()).body.review, 1);
  assert.equal((await flushQueue(env, 5)).done, 0);
  assert.equal(hs.calls.filter(c => c.method === 'POST' && c.path === '/crm/v3/objects/contacts').length, 2);
  assert.equal((await approve()).body.changed, 2);
  assert.equal((await flushQueue(env, 5)).done, 2);
  assert.equal(hs.calls.filter(c => c.method === 'POST' && c.path === '/crm/v3/objects/contacts').at(-1).body.properties.firstname, '가상보호자');
});

test('2차 검수 — 개별·전체 승인은 화면이 본 판만 처리한다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env), key = await mungilKey(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'stale-mungil', lead({ phone: booking().phone, child: { name: booking().childName } }));
  await putDoc(env, admin, 'leads', 'stable', lead({ phone: '010-0000-0010' }));
  const read = async () => (await queue(env, admin, '?status=pending')).items;
  const submit = (op, items) => call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op, ids: items?.map(i => i.id), items: items?.map(({ id, version }) => ({ id, version })) } });
  const seen = await read();
  const one = [seen.find(i => i.leadId === 'stale-mungil' && i.kind === 'contact')];
  assert.equal((await intake(env, key)).body.leadId, 'stale-mungil');
  const single = await submit('approve', one);
  assert.deepEqual([single.body.changed, single.body.stale], [0, 1]);
  await putDoc(env, admin, 'leads', 'unseen', lead({ phone: '010-0000-0011' }));
  const bulk = await submit('approveAll', seen);
  assert.deepEqual([bulk.body.changed, bulk.body.stale], [2, 2]);
  const fresh = await read();
  assert.equal(fresh.length, 4);
  assert.equal(fresh.find(i => i.leadId === 'stale-mungil' && i.kind === 'contact').preview.lead.name, '가상보호자');
  assert.equal(fresh.find(i => i.leadId === 'stale-mungil' && i.kind === 'deal').payload.stage, 'booked');
  assert.equal((await submit('approveAll')).status, 400);
  assert.equal((await call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'approve', ids: [fresh[0].id] } })).status, 400);
  const target = fresh.find(i => i.leadId === 'unseen' && i.kind === 'contact');
  env.DB.database.prepare("UPDATE crm_documents SET data=json_set(data,'$.name','가상수정') WHERE collection='leads' AND id='unseen'").run();
  assert.equal((await submit('approve', [target])).body.stale, 1);
  assert.equal((await submit('approveAll', await read())).body.changed, 4);
});

test('3차 검수 — 상태별로 대기 301건 전체를 읽고 완료 목록은 제한한다', async () => {
  const env = envFor(), admin = await setupAdmin(env);
  const insert = env.DB.database.prepare("INSERT INTO crm_sync_queue(id,kind,track,lead_id,status,payload,created_at,updated_at,created_by) VALUES(?,'contact','quick','queue-fixture',?,'{}',?,?,'admin')");
  for (let i = 0; i < 501; i++) insert.run('q_fixture_' + i, i < 301 ? 'pending' : 'done', i + 1, i + 1);
  const pending = await queue(env, admin, '?status=pending');
  assert.equal(pending.items.length, 301);
  assert.equal(pending.items.at(-1).id, 'q_fixture_0');
  assert.equal((await queue(env, admin, '?status=done&limit=200')).items.length, 200);
});

test('3차 검수 — 크레딧이 바뀐 연락처 판은 거절하고 실제 HubSpot 속성은 승인 미리보기와 같다', async () => {
  const hs = fakeHubspot({ 'GET /crm/v3/properties/contacts': () => ({
    results: ['wb_credit_balance', 'wb_partner', 'wb_referrer_contact_id'].map(name => ({ name }))
  }) }), env = envFor(hs), admin = await setupAdmin(env);
  await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'preview-fixture', lead());
  const read = async () => (await queue(env, admin, '?status=pending')).items;
  const before = (await read()).find(i => i.kind === 'contact');
  env.DB.database.prepare("INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted) VALUES('credits','credit-fixture',?,1,'admin',0)")
    .run(JSON.stringify({leadId:'preview-fixture', amount:23}));
  env.DB.database.prepare("INSERT INTO crm_hs_links(contact_id,lead_id,linked_at) VALUES('105','referrer-fixture',1)").run();
  env.DB.database.prepare("INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted) VALUES('partners','partner-fixture',?,1,'admin',0)")
    .run(JSON.stringify({ name: '가상파트너' }));
  env.DB.database.prepare("UPDATE crm_documents SET data=json_set(data,'$.partnerId','partner-fixture','$.referrerLeadId','referrer-fixture') WHERE collection='leads' AND id='preview-fixture'").run();
  await putDoc(env, admin, 'activities', 'note-fixture', { leadId: 'preview-fixture', type: 'msg', at: '2026-12-03', text: '합성 상담 기록' });
  const fresh = await read();
  const contact = fresh.find(i => i.kind === 'contact');
  const submit = items => call(env, 'POST', '/api/hubspot/queue', { token: admin, body: { op: 'approveAll', items: items.map(({id,version}) => ({id,version})) } });
  assert.equal((await submit([before])).body.stale, 1);
  assert.equal(contact.preview.writes?.contactCreate.wb_credit_balance, '23');
  assert.equal(contact.preview.writes.contactCreate.wb_partner, '가상파트너');
  assert.equal(contact.preview.writes.contactCreate.wb_referrer_contact_id, '105');
  assert.equal((await submit(fresh)).body.changed, 3);
  assert.equal((await flushQueue(env, 5)).done, 3);
  for (const [kind, props] of [
    ['contacts', contact.preview.writes.contactCreate],
    ['deals', fresh.find(i => i.kind === 'deal').preview.writes.dealCreate],
    ['notes', fresh.find(i => i.kind === 'note').preview.writes.note]
  ]) {
    assert.deepEqual(hs.calls.find(c => c.method === 'POST' && c.path === '/crm/v3/objects/' + kind).body.properties, props);
  }
});

test('3차 검수 — 자동화 중 수동 승인 줄에 수정이 합쳐지면 새 판을 검토한다', async () => {
  const { env, admin } = await syncSetup();
  await putDoc(env, admin, 'leads', 'manual-fixture', lead());
  assert.equal((await approveQueue(env, admin)).body.changed, 2);
  assert.equal((await syncCall(env, admin, { enabled: true })).status, 200);
  const original = await storedLead(env, 'manual-fixture');
  const edited = await putDoc(env, admin, 'leads', 'manual-fixture', lead({ name: '가상수정' }), { expectedUpdatedAt: original.updated_at });
  assert.equal(edited.body.results[0].queued, 1);
  const contact = (await queue(env, admin, '?leadId=manual-fixture')).items.find(i => i.kind === 'contact');
  assert.equal(contact.status, 'pending');
  assert.equal(contact.preview.writes.contactCreate.firstname, '가상수정');
});

test('3차 검수 — 승인 뒤 딜 매핑이 바뀌면 새 단계로 보내기 전에 다시 검토한다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), admin = await setupAdmin(env);
  const map = await saveMapping(env, admin, hs);
  await putDoc(env, admin, 'leads', 'mapping-fixture', lead());
  await approveQueue(env, admin);
  map.inspection.stageMap.inquiry = 'fixture-revised-stage';
  await putDoc(env, admin, 'settings', 'main', { hubspot: { enabled: true, map } });
  assert.equal((await flushQueue(env, 5)).done, 1);
  assert.ok(!hs.calls.some(c => c.method === 'POST' && c.path === '/crm/v3/objects/deals'));
  const [deal] = (await queue(env, admin, '?status=pending')).items;
  assert.match(deal.error, /다시 검토/);
  assert.equal(deal.preview.writes.dealCreate.dealstage, 'fixture-revised-stage');
  await approveQueue(env, admin);
  assert.equal((await flushQueue(env, 5)).done, 1);
  assert.deepEqual(hs.calls.find(c => c.method === 'POST' && c.path === '/crm/v3/objects/deals').body.properties,
    deal.preview.writes.dealCreate);
});

test('이음길은 직원에게 한국 시간 접수월 집계만, 관리자 백업에 원본을 제공한다', async () => {
  const env = envFor(), admin = await setupAdmin(env);
  const { token } = await makeStaff(env, admin, '합성');
  const path = '/api/eumgil/stats?ym=2026-12';
  assert.equal((await call(env, 'GET', path)).status, 401);
  assert.equal((await call(env, 'GET', '/api/eumgil/stats?ym=2026-13', { token })).status, 400);
  assert.notEqual((await call(env, 'POST', '/api/ext/eumgil-result', { token, body: {} })).status, 200);
  const insert = env.DB.database.prepare("INSERT INTO crm_eumgil_results VALUES (?,?,'합성상품',?,?,?,'phone','',?)");
  const start = Date.parse('2026-12-01T00:00:00+09:00'), end = Date.parse('2027-01-01T00:00:00+09:00');
  for (const [i, at] of [start - 1, start, start + 1, end - 1, end].entries())
    insert.run('ref-' + i, '센터 검사', i === 2 ? '미성사' : '성사', i === 2 ? 0 : 100, i === 2 ? 'T' : '', at);
  insert.run('ref-5', '함께해요', '미성사', 0, 'T', start);
  insert.run('ref-6', '함께해요', '미성사', 0, 'C', start);
  const { body } = await call(env, 'GET', path, { token });
  assert.deepEqual(body.total, { won: 2, lost: 3, amount: 200, reasons: { T: 2, C: 1 } });
  assert.deepEqual(body.groups, [
    { group: '센터 검사', won: 2, lost: 1, amount: 200, reasons: { T: 1 } },
    { group: '함께해요', won: 0, lost: 2, amount: 0, reasons: { T: 1, C: 1 } }
  ]);
  assert.equal((await call(env, 'GET', '/api/export', { token })).status, 403);
  const backup = (await call(env, 'GET', '/api/export', { token: admin })).body;
  assert.equal(backup.eumgilResults.length, 7);
  assert.equal(backup.queue.length, 0);
  assert.equal(backup.docs.filter(d => d.c === 'leads').length, 0);
});

const EUMGIL_PATH = '/api/integrations/eumgil/result';
const resultSample = { ref: 'eumgil-42', group: '센터 검사', product: '웩슬러 지능', stage: '성사',
  amount: 100000, reason: '', channel: 'phone', grade: '초1' };
async function eumgilFixture(env, ch, { owner = 'eumgil', scope = 'write', expired = false, revoked = false } = {}) {
  const token = 'egl_' + ch.repeat(43), now = Date.now();
  await env.DB.prepare('INSERT INTO wb_mcp_keys (id,owner,token_hash,name,scope,created_at,expires_at,revoked_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(ch, owner, await hashKey(token), '합성', scope, now - 10000, now + (expired ? -1 : 60000), revoked ? now : null).run();
  return token;
}
test('이음길 전용 쓰기 권한과 만료·폐기·문길·직원 키를 구분한다', async () => {
  const env = envFor();
  for (const token of [undefined, 'egl_' + '0'.repeat(43), await setupAdmin(env), await mungilKey(env),
    await eumgilFixture(env, 'a', { expired: true }), await eumgilFixture(env, 'b', { revoked: true }),
    await eumgilFixture(env, 'c', { owner: 'mungil' }), await eumgilFixture(env, 'd', { scope: 'read' })]) {
    assert.equal((await call(env, 'POST', EUMGIL_PATH, { token, body: resultSample })).status, 401);
  }
  const token = await eumgilFixture(env, 'e');
  assert.equal((await intake(env, token)).status, 401);
  assert.equal((await call(env, 'GET', '/api/docs', { token })).status, 401);
  assert.equal((await call(env, 'GET', EUMGIL_PATH, { token })).status, 405);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM crm_eumgil_results').first()).n, 0);
});

test('이음길은 UTF-8 JSON 한 건과 실제 스트림 64,000바이트까지 허용한다', async () => {
  const env = envFor(), token = await eumgilFixture(env, 'a');
  const post = (body, headers = {}) => worker.fetch(new Request(BASE + EUMGIL_PATH, {
    method: 'POST', body, duplex: 'half', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers }
  }), env, {});
  const data = Buffer.from(JSON.stringify(resultSample));
  const full = Buffer.concat([data, Buffer.alloc(64000 - data.length, 32)]);
  const stream = new ReadableStream({ start(c) { c.enqueue(full); c.enqueue(Uint8Array.of(32)); c.close(); } });
  assert.equal((await post(stream)).status, 413);
  assert.equal((await post(data, { 'Content-Length': '64001' })).status, 413);
  assert.equal((await post(data, { 'Content-Type': 'text/plain' })).status, 415);
  for (const body of ['{}{}', '[]', 'null', Uint8Array.of(255)]) assert.equal((await post(body)).status, 400);
  assert.deepEqual(await (await post(full)).json(), { result: 'created' });
});

test('이음길은 상품명 낱말을 사람 이름으로 추정하지 않는다', async () => {
  const env = envFor(), token = await eumgilFixture(env, 'a');
  const products = ['한국사 특강', '신학기 특강', '학부모님 상담', '고등학생 컨설팅', '오전반',
    '서술형 대비', '전과목 관리', '이해력 향상', '정독반', '백일장 대비', '유치부', '강남점 수업', '초등학생 독해',
    '김가상 검사', '합성학생'];
  for (const [i, product] of products.entries()) {
    const body = { ...resultSample, ref: 'product-' + i, product };
    const r = await call(env, 'POST', EUMGIL_PATH, { token, body });
    assert.equal(r.status, 200, product);
    assert.deepEqual(r.body, { result: 'created' }, product);
  }
});

test('이음길 추가 필드·명시된 이름·전화·잘못된 결과는 저장하지 않는다', async () => {
  const env = envFor(), token = await eumgilFixture(env, 'a');
  for (const patch of [{ ref: '_bad' }, { ref: 'a'.repeat(65) }, { ref: '010-0000-0001' },
    { product: '010 0000 0001' }, { product: '학생: 합성' }, { product: '이름: 합성' }, { product: 'enrollId=1' },
    { product: 'test@example.invalid' }, { product: '000000-1000000' },
    { product: '' }, { studentName: '합성' }, { enrollId: 1 }, { phone: '' }, { siblingName: '' }, { extra: 1 },
    { group: '기타' }, { stage: '대기' }, { amount: -1 }, { amount: 0.1 }, { amount: '0' },
    { reason: 'U' }, { stage: '미성사', reason: 'T' }, { stage: '미성사', amount: 0, reason: 'X' },
    { grade: '합성' }, { channel: 'bad' }]) {
    const r = await call(env, 'POST', EUMGIL_PATH, { token, body: { ...resultSample, ...patch } });
    assert.equal(r.status, 400);
  }
  assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM crm_eumgil_results').first()).n, 0);
});

test('이음길 동시 재전송은 최초 접수만 저장하며 리드·활동·HubSpot에 쓰지 않는다', async () => {
  const hs = fakeHubspot(), env = envFor(hs), token = await eumgilFixture(env, 'a');
  const send = patch => call(env, 'POST', EUMGIL_PATH, { token, body: { ...resultSample, ...patch } });
  const pair = await Promise.all([send(), send()]);
  assert.deepEqual(pair.map(r => r.body.result).sort(), ['created', 'same']);
  assert.deepEqual((await send({ amount: 1 })).body, { result: 'same' });
  for (const [i, reason] of [...'PTCWNU'].entries()) {
    const lost = { ref: i, product: '주의력 검사', stage: '미성사', reason, amount: 0, grade: '', channel: undefined };
    assert.deepEqual((await send(lost)).body, { result: 'created' });
    assert.deepEqual((await send({ ...lost, ref: String(i) })).body, { result: 'same' });
  }
  const row = await env.DB.prepare('SELECT COUNT(*) n, SUM(amount) total FROM crm_eumgil_results').first();
  assert.equal(row.n, 7);
  assert.equal(row.total, 100000);
  for (const table of ['crm_documents', 'crm_sync_queue', 'crm_mungil_bookings'])
    assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM ' + table).first()).n, 0);
  assert.equal(hs.calls.length, 0);
});
