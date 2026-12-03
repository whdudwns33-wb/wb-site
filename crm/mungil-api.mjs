// 문길 예약 전용 입구. 직원 저장과 달리 HubSpot 반영 큐를 만들지 않는다.
import CORE from './crm-core.js';
import { hashKey } from '../shared/read-mcp.mjs';
import { apiKey } from './mcp-keys.mjs';
import { changesOf, fail, findPii, isPlainObject, json, kstToday, parseJson, sha256Hex } from './crm-shared.mjs';

export const MUNGIL_KEY_PREFIX = 'mgl_';
export const MUNGIL_KEY_OWNER = 'mungil';
const MAX_BYTES = 8 * 1024;
const CHANNELS = {
  phone: '센터폰', kakao: '기타', kakao_booking: '기타', naver_booking: '기타',
  referral: '지인추천', visit: '기타', other: '기타'
};
const TEST_TYPES = { wechsler: '웩슬러', temperament: '성향기질', holland: '성향기질', full: '복합' };
const CANCEL_NOTE = '문길 예약 취소';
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
  const { ref, status } = body;
  if (typeof ref !== 'string' || !/^mungil-[1-9]\d{0,18}$/.test(ref) || !['booked', 'cancelled'].includes(status)) return null;
  if (status === 'cancelled') return { ref, status };
  const { childName, guardianName, dob, grade, phone, test, bookedAt, channel } = body;
  if ([childName, guardianName, dob, grade, phone, test, bookedAt, channel].some(v => v != null && typeof v !== 'string')) return null;
  const digits = (phone || '').replace(/\D/g, '');
  if (!childName?.trim() || (phone?.trim() && !/^\d{8,15}$/.test(digits)) || (dob && !CORE.validYmd(dob))) return null;
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(bookedAt || '') || !CORE.validYmd(bookedAt.slice(0, 10))) return null;
  if (channel && (channel.length > 80 || /[\x00-\x1f\x7f]/.test(channel) || CORE.hasPii(channel))) return null;
  // 금액과 외부 예약 식별자는 계약상 받아도 CRM에 저장할 목적이 없다.
  const testCode = Object.hasOwn(TEST_TYPES, test) || test === 'attention' ? test : 'unknown';
  return { ref, status, childName, guardianName: guardianName || '', dob: dob || '', grade: grade || '', digits, test: testCode, bookedAt, channel: channel || 'other' };
}

function bookedLead(previous, booking, today, link) {
  const { childName, guardianName, dob, grade, digits, test, bookedAt, channel } = booking;
  const type = Object.hasOwn(TEST_TYPES, test) ? TEST_TYPES[test] : '';
  const date = bookedAt.slice(0, 10);
  const keepStage = previous && (previous.pipeline !== 'inspection' ||
    (!CORE.isMungilBookingStage(previous.stage) && !(previous.stage === 'lost' && link?.status === 'cancelled' && previous.outcome?.note === CANCEL_NOTE)));
  return {
    ...previous,
    ...(keepStage ? {} : { pipeline: 'inspection', stage: 'booked', stageAt: previous?.stage === 'booked' ? previous.stageAt : today, status: 'open', outcome: null }),
    owner: previous?.owner || 'admin',
    name: guardianName || previous?.name,
    phone: digits || previous?.phone,
    child: { ...previous?.child, name: childName, birth: dob || previous?.child?.birth, grade: grade || previous?.child?.grade },
    interests: [...new Set([...(previous?.interests || []), '검사'])],
    // 기존 파트너 관계는 보존하고 문길 경로는 원문으로 표시한다.
    channel: previous?.channel === '파트너' && previous.partnerId ? previous.channel :
      Object.hasOwn(CHANNELS, channel) ? CHANNELS[channel] : '기타',
    inspection: { type, date },
    retestDue: CORE.retestDue(date, type),
    mungil: { channel, bookedAt, test, status: 'booked' }
  };
}

function cancelLead(previous, today) {
  const mungil = { ...previous.mungil, status: 'cancelled' };
  if (previous.pipeline === 'academy') return { ...previous, mungil };
  const followups = (previous.followups || []).map(f => f.status === 'pending' ? { ...f, status: 'skipped', note: f.note || CANCEL_NOTE } : f);
  return { ...previous, mungil, stage: 'lost', stageAt: today, status: 'lost', outcome: { status: 'lost', at: today, reason: 'U', note: CANCEL_NOTE }, followups };
}

async function saveBooking(db, booking) {
  const hash = await sha256Hex(JSON.stringify(booking));
  const cancelled = booking.status === 'cancelled';
  const reply = (leadId, merged) => json({ ok: true, leadId, merged });
  for (let attempt = 0; attempt < 4; attempt++) {
    const link = await db.prepare('SELECT * FROM crm_mungil_bookings WHERE ref=?').bind(booking.ref).first();
    if (cancelled && !link) return reply(null, false);
    const columns = 'SELECT id,data,updated_at FROM crm_documents WHERE ';
    const row = link
      ? await db.prepare(columns + "collection='leads' AND id=? AND deleted=0").bind(link.lead_id).first()
      : booking.digits && await db.prepare(columns + OPEN_PHONE + ' ORDER BY updated_at DESC,id LIMIT 1').bind(booking.digits).first();
    if (link && !row) {
      if (cancelled) return reply(link.lead_id, !!link.merged);
      return fail('LEAD_DELETED', '연결된 고객이 삭제되었습니다', 409);
    }
    if (link?.payload_hash === hash) return reply(link.lead_id, !!link.merged);
    const previous = row ? parseJson(row.data) : null;
    const leadId = row?.id || 'ld_' + crypto.randomUUID();
    const merged = link ? !!link.merged : !!row;
    const today = kstToday();
    const next = cancelled ? cancelLead(previous, today) : bookedLead(previous, booking, today, link);
    const verdict = CORE.validateLead(next, { today, allowMissingChildName: cancelled });
    if (!verdict.ok) return fail('INVALID', '예약 고객 정보가 올바르지 않습니다');
    const data = { ...previous, ...verdict.data, mungil: next.mungil };
    if (findPii(data, '', ['phone', 'email', 'hubspot', 'creditBalanceHs'])) return fail('INVALID', '예약 고객 정보가 올바르지 않습니다');
    const currentAt = row?.updated_at || 0;
    const now = Date.now(), updatedAt = Math.max(now, currentAt + 1);
    const eventId = crypto.randomUUID();
    // 연결표가 자기 버전과 리드 버전을 동시에 선점한다. 새 고객이면 그 사이 같은 전화 리드가 생겼는지도 확인한다.
    // 뒤 문장은 이번 event_id가 반영됐을 때만 쓰므로 경쟁에서 밀린 배치와 실패한 배치는 일부만 남지 않는다.
    const selectEvent = `EXISTS (SELECT 1 FROM crm_mungil_bookings WHERE ref=? AND event_id=?)`;
    const checkPhone = !row && !!booking.digits;
    const guards = checkPhone ? ` AND NOT EXISTS (SELECT 1 FROM crm_documents WHERE ${OPEN_PHONE})` : '';
    const statements = [
      db.prepare(`INSERT INTO crm_mungil_bookings(ref,lead_id,merged,status,payload_hash,event_id)
        SELECT ?,?,?,?,?,? WHERE COALESCE((SELECT event_id FROM crm_mungil_bookings WHERE ref=?),'')=?
        AND COALESCE((SELECT updated_at FROM crm_documents WHERE collection='leads' AND id=? AND deleted=0),0)=?
        AND NOT EXISTS (SELECT 1 FROM crm_hs_inflight WHERE lead_id=? AND expires_at>?)${guards}
        ON CONFLICT(ref) DO UPDATE SET status=excluded.status,payload_hash=excluded.payload_hash,event_id=excluded.event_id`)
        .bind(booking.ref, leadId, Number(merged), booking.status, hash, eventId, booking.ref, link?.event_id || '', leadId, currentAt, leadId, now,
          ...(checkPhone ? [booking.digits] : [])),
      db.prepare(`INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted)
        SELECT 'leads',?,?,?,'mungil',0 WHERE ${selectEvent}
        ON CONFLICT(collection,id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
        .bind(leadId, JSON.stringify(data), updatedAt, booking.ref, eventId)
    ];
    if (link?.status !== booking.status) {
      const activity = CORE.validateActivity({ leadId, type: 'note', text: cancelled ? CANCEL_NOTE : '문길에서 넘어옴', at: today, ts: updatedAt, by: 'mungil' }, { today }).data;
      statements.push(db.prepare(`INSERT INTO crm_documents(collection,id,data,updated_at,updated_by,deleted)
        SELECT 'activities',?,?,?,'mungil',0 WHERE ${selectEvent}`)
        .bind('ac_' + eventId, JSON.stringify(activity), updatedAt, booking.ref, eventId));
    }
    const [saved] = await db.batch(statements);
    if (changesOf(saved)) return reply(leadId, merged);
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
