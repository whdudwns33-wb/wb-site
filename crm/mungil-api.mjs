// 문길 예약 전용 입구. 직원 저장과 달리 HubSpot 반영 큐를 만들지 않는다.
import CORE from './crm-core.js';
import { hashKey } from '../shared/read-mcp.mjs';
import { dealName } from './hubspot.mjs';
import { apiKey } from './mcp-keys.mjs';
import { changesOf, fail, findPii, isPlainObject, json, kstToday, parseJson, same } from './crm-shared.mjs';

export const MUNGIL_KEY_PREFIX = 'mgl_';
export const MUNGIL_KEY_OWNER = 'mungil';
const MAX_BYTES = 8 * 1024;
const CHANNELS = {
  phone: '센터폰', kakao: '기타', kakao_booking: '기타', naver_booking: '기타',
  referral: '지인추천', visit: '기타', other: '기타'
};
const TEST_TYPES = { wechsler: '웩슬러', temperament: '성향기질', holland: '성향기질', full: '복합', attention: '주의력' };
const CANCEL_NOTE = '문길 예약 취소';
const REVIEW_NOTE = '문길 예약으로 고객 정보가 바뀌었습니다. 다시 검토해 주세요';
// ponytail: 기존 리드의 전화는 숫자·하이픈으로 정규화된다. 조회가 느려지면 전화 숫자열에 인덱스를 추가한다.
const OPEN_PHONE = `collection='leads' AND deleted=0 AND json_extract(data,'$.status')='open'
  AND json_extract(data,'$.stage') NOT IN ('won','lost','churned')
  AND replace(json_extract(data,'$.phone'), '-', '')=?`;

async function authorize(db, request) {
  const key = apiKey(request.headers.get('Authorization'));
  if (!key?.startsWith(MUNGIL_KEY_PREFIX)) return false;
  return !!await db.prepare(`SELECT id FROM wb_mcp_keys
    WHERE token_hash=? AND owner=? AND scope='write' AND revoked_at IS NULL AND expires_at>?`)
    .bind(await hashKey(key), MUNGIL_KEY_OWNER, Date.now()).first();
}

async function readBooking(request) {
  const tooLarge = () => fail('TOO_LARGE', '예약 본문은 8KB까지입니다', 413);
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES) return tooLarge();
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail('MEDIA_TYPE', 'application/json이 필요합니다', 415);
  }
  if (!request.body) return fail('INVALID', '예약 JSON 객체 한 건이 필요합니다');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) return tooLarge();
      text += decoder.decode(value, { stream: true });
    }
    const body = parseJson(text + decoder.decode());
    if (isPlainObject(body)) return body;
  } catch {
    // 읽을 수 없는 본문은 요청 내용을 돌려주지 않고 400으로 처리한다.
  } finally {
    if (bytes > MAX_BYTES) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return fail('INVALID', '예약 JSON 객체 한 건이 필요합니다');
}

function bookingOf(body) {
  const { ref, status, version } = body;
  if (typeof ref !== 'string' || !/^mungil-[1-9]\d{0,18}$/.test(ref) || !['booked', 'cancelled'].includes(status)) return null;
  if (!Number.isSafeInteger(version) || version < 1) return null;
  if (status === 'cancelled') return { ref, status, version };
  const { childName, guardianName, dob, grade, phone, test, bookedAt, channel } = body;
  if ([childName, guardianName, dob, grade, phone, test, bookedAt, channel].some(v => v != null && typeof v !== 'string')) return null;
  const digits = (phone || '').replace(/\D/g, '');
  if (!childName?.trim() || (phone?.trim() && !/^\d{8,15}$/.test(digits)) || (dob && !CORE.validYmd(dob))) return null;
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(bookedAt || '') || !CORE.validYmd(bookedAt.slice(0, 10))) return null;
  if (channel && (channel.length > 80 || /[\x00-\x1f\x7f]/.test(channel) || CORE.hasPii(channel))) return null;
  // 금액과 외부 예약 식별자는 계약상 받아도 CRM에 저장할 목적이 없다.
  const testCode = Object.hasOwn(TEST_TYPES, test) ? test : 'unknown';
  return { ref, status, version, childName, guardianName: guardianName || '', dob: dob || '', grade: grade || '', digits, test: testCode, bookedAt, channel: channel || 'other' };
}

function withBooking(lead, mungil) {
  const type = TEST_TYPES[mungil.test] || '';
  const date = mungil.bookedAt.slice(0, 10);
  return { ...lead, inspection: { type, date }, retestDue: CORE.retestDue(date, type), mungil };
}

function bookedLead(previous, booking, mungil, today) {
  const { childName, guardianName, dob, grade, digits, channel } = booking;
  const keepStage = previous && (previous.pipeline !== 'inspection' ||
    (!CORE.isMungilBookingStage(previous.stage) && !(previous.stage === 'lost' && previous.mungil?.status === 'cancelled' && previous.outcome?.note === CANCEL_NOTE)));
  return withBooking({
    ...previous,
    ...(keepStage ? {} : { pipeline: 'inspection', stage: 'booked', stageAt: previous?.stage === 'booked' ? previous.stageAt : today, status: 'open', outcome: null }),
    owner: previous?.owner || 'admin',
    name: guardianName || previous?.name,
    phone: digits || previous?.phone,
    child: previous?.child || { name: childName, birth: dob, grade },
    interests: [...new Set([...(previous?.interests || []), '검사'])],
    // 기존 파트너 관계는 보존하고 문길 경로는 원문으로 표시한다.
    channel: previous?.channel === '파트너' && previous.partnerId ? previous.channel :
      Object.hasOwn(CHANNELS, channel) ? CHANNELS[channel] : '기타'
  }, mungil);
}

function cancelLead(previous, today) {
  const mungil = { ...previous.mungil, status: 'cancelled' };
  if (previous.pipeline === 'academy') return { ...previous, mungil };
  const followups = (previous.followups || []).map(f => f.status === 'pending' ? { ...f, status: 'skipped', note: f.note || CANCEL_NOTE } : f);
  return { ...previous, mungil, stage: 'lost', stageAt: today, status: 'lost', outcome: { status: 'lost', at: today, reason: 'U', note: CANCEL_NOTE }, followups };
}

function sameChild(data, { childName, dob }) {
  const normalize = name => CORE.clean(name, Infinity).replace(/\s+/g, '').toLowerCase();
  const child = data?.child;
  return !!child?.name && normalize(child.name) === normalize(childName) && (!child.birth || !dob || child.birth === dob);
}

async function saveBooking(db, booking) {
  const cancelled = booking.status === 'cancelled';
  const bookingData = cancelled ? null : { channel: booking.channel, bookedAt: booking.bookedAt, test: booking.test, status: 'booked' };
  const openPhone = "SELECT id,data,updated_at FROM crm_documents WHERE " + OPEN_PHONE + " ORDER BY updated_at DESC,id";
  for (let attempt = 0; attempt < 4; attempt++) {
    const link = await db.prepare('SELECT * FROM crm_mungil_bookings WHERE ref=?').bind(booking.ref).first();
    if (booking.version <= Number(link?.version || 0)) return json({ ok: true, stale: true });
    const checkPhone = !link?.lead_id && !cancelled && !!booking.digits;
    const candidates = checkPhone ? (await db.prepare(openPhone).bind(booking.digits).all()).results : [];
    const matches = candidates.filter(candidate => sameChild(parseJson(candidate.data), booking));
    const row = link?.lead_id
      ? await db.prepare("SELECT id,data,updated_at FROM crm_documents WHERE collection='leads' AND id=? AND deleted=0").bind(link.lead_id).first()
      : matches.find(candidate => booking.dob && parseJson(candidate.data).child.birth === booking.dob) || matches[0];
    if (link?.lead_id && !row && !cancelled) return fail('LEAD_DELETED', '연결된 고객이 삭제되었습니다', 409);
    const leadId = row?.id || link?.lead_id || (cancelled ? null : 'ld_' + crypto.randomUUID());
    const merged = link?.lead_id ? !!link.merged : !!row;
    const duplicates = row ? [] : candidates.map(candidate => candidate.id);
    const currentAt = row?.updated_at || 0;
    const now = Date.now(), updatedAt = Math.max(now, currentAt + 1);
    const eventId = crypto.randomUUID();
    // 참조 버전, 리드 버전, 처음 대조한 전화 후보가 그대로일 때만 이 배치가 반영된다.
    const selectEvent = 'EXISTS (SELECT 1 FROM crm_mungil_bookings WHERE ref=? AND event_id=?)';
    const guards = checkPhone ? ' AND (SELECT json_group_array(json_array(id,updated_at)) FROM (' + openPhone + '))=?' : '';
    const statements = [
      db.prepare(`INSERT INTO crm_mungil_bookings(ref,lead_id,merged,status,version,booking,updated_at,event_id)
        SELECT ?,?,?,?,?,?,?,? WHERE COALESCE((SELECT version FROM crm_mungil_bookings WHERE ref=?),0)=?
        AND COALESCE((SELECT updated_at FROM crm_documents WHERE collection='leads' AND id=? AND deleted=0),0)=?
        AND NOT EXISTS (SELECT 1 FROM crm_hs_inflight WHERE lead_id=? AND expires_at>?)${guards}
        ON CONFLICT(ref) DO UPDATE SET lead_id=excluded.lead_id,merged=excluded.merged,status=excluded.status,
          version=excluded.version,booking=COALESCE(excluded.booking,crm_mungil_bookings.booking),updated_at=excluded.updated_at,event_id=excluded.event_id`)
        .bind(booking.ref, leadId, Number(merged), booking.status, booking.version, bookingData && JSON.stringify(bookingData), updatedAt, eventId,
          booking.ref, Number(link?.version || 0), leadId, currentAt, leadId, now,
          ...(checkPhone ? [booking.digits, JSON.stringify(candidates.map(item => [item.id, item.updated_at]))] : []))
    ];
    if (row || !cancelled) {
      const today = kstToday();
      const previous = row ? parseJson(row.data) : null;
      let next;
      if (cancelled && link.status === 'cancelled') {
        next = previous;
      } else if (cancelled) {
        const remaining = await db.prepare(`SELECT booking FROM crm_mungil_bookings
          WHERE lead_id=? AND status='booked' AND ref<>? ORDER BY updated_at DESC,ref LIMIT 1`).bind(leadId, booking.ref).first();
        const active = remaining && parseJson(remaining.booking);
        next = !active ? cancelLead(previous, today) : same(active, previous.mungil) ? previous : withBooking(previous, active);
      } else {
        next = bookedLead(previous, booking, bookingData, today);
      }
      const verdict = CORE.validateLead(next, { today, allowMissingChildName: cancelled });
      if (!verdict.ok) return fail('INVALID', '예약 고객 정보가 올바르지 않습니다');
      const data = { ...previous, ...verdict.data, child: previous?.child || verdict.data.child, mungil: next.mungil };
      if (findPii(data, '', ['phone', 'email', 'hubspot', 'creditBalanceHs'])) return fail('INVALID', '예약 고객 정보가 올바르지 않습니다');
      statements.push(db.prepare(`INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted)
        SELECT 'leads',?,?,?,'mungil',0 WHERE ${selectEvent}
        ON CONFLICT(collection,id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
        .bind(leadId, JSON.stringify(data), updatedAt, booking.ref, eventId));
      if (previous && !same(data, previous)) {
        statements.push(db.prepare(`UPDATE crm_sync_queue SET
          payload=CASE WHEN kind='deal' AND json_extract(payload,'$.pipeline')=?
            THEN json_set(json_remove(payload,'$._approval'),'$.stage',?,'$.dealName',?)
            ELSE json_remove(payload,'$._approval') END,
          error=CASE WHEN status='approved' THEN ? ELSE error END,
          decided_at=CASE WHEN status='approved' THEN NULL ELSE decided_at END,
          decided_by=CASE WHEN status='approved' THEN NULL ELSE decided_by END,
          status='pending', updated_at=MAX(?,updated_at+1)
          WHERE lead_id=? AND status IN ('pending','approved') AND ${selectEvent}`)
          .bind(data.pipeline, data.stage, dealName(data, data.pipeline), REVIEW_NOTE, now, leadId, booking.ref, eventId));
      }
      if (link?.status !== booking.status || !link?.lead_id) {
        const text = cancelled ? CANCEL_NOTE : ['문길에서 넘어옴',
          ...(duplicates.length ? ['같은 전화 리드 있음: ' + duplicates.map(id => '#' + id).join(', ')] : [])].join('\n');
        const activity = CORE.validateActivity({ leadId, type: 'note', text, at: today, ts: updatedAt, by: 'mungil' }, { today }).data;
        statements.push(db.prepare(`INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted)
          SELECT 'activities',?,?,?,'mungil',0 WHERE ${selectEvent}`)
          .bind('ac_' + eventId, JSON.stringify(activity), updatedAt, booking.ref, eventId));
      }
    }
    const [saved] = await db.batch(statements);
    if (changesOf(saved)) return json({ ok: true, leadId, merged, ...(duplicates.length ? { possibleDuplicates: duplicates } : {}) });
  }
  return fail('BUSY', '고객 저장이 진행 중입니다. 잠시 후 다시 보내 주세요', 503);
}

export async function handleMungilBooking(request, env) {
  try {
    if (!await authorize(env.DB, request)) return fail('AUTH', '문길 키가 필요합니다', 401);
    const body = await readBooking(request);
    if (body instanceof Response) return body;
    const booking = bookingOf(body);
    if (!booking) return fail('INVALID', '문길 예약 형식이 올바르지 않습니다');
    return await saveBooking(env.DB, booking);
  } catch {
    return fail('SERVER', '문길 예약을 저장하지 못했습니다', 500);
  }
}
