/**
 * 교재 주문 문자를 거래처(출판사)에 실제로 보낸다.
 *
 * director-report-send.js와 같은 안전장치를 따른다 — 다만 그건 원장 본인
 * 테스트 번호 하나에만 고정해서 열어둔 것이고, 여긴 거래처마다 번호가 다르므로
 * "번호를 앱이 정하게 하면 안 된다"는 원칙을 다른 방식으로 지킨다:
 *   · 앱은 거래처 "이름"만 보낸다. 실제 전화번호는 앱이 절대 못 보내고,
 *     서버가 자기만 아는 비밀키(BOOK_VENDOR_PHONES)에서 찾는다.
 *     상형총판의 원본 키(상형출판사)는 전용 비밀키가 있으면 그 값을 우선한다.
 *   · 문자 내용도 앱이 자유 텍스트로 못 보낸다. 서버가 주문 지시서(taskId)를
 *     D1에서 직접 읽어 정해진 틀로 만든다.
 *   · 코드가 배포돼도 기본은 꺼짐 — WB_BOOK_ORDER_SEND_ENABLED가 'true'여야
 *     실제로 나간다. 거래처 번호를 다 확인하기 전에는 이 스위치를 켜지 않는다.
 *   · 하루 발송 한도를 둬서 실수로 반복 클릭해도 폭주하지 않는다.
 *
 *   POST /book-order-send { app, auth, taskId } → 실제 주문
 *   POST /book-order-send { app, auth, action:'sample' } → root/allowlist manager 본인 일일 샘플
 *   POST /book-order-send { app, auth, action:'retry-rejected' } → 확정 거절 배치만 당일 1회 재시도
 */

import { bookOrderMessageFitsEucKr } from './book-order-euc-kr.js';
import {
  acquireBookOrderDispatchLock,
  releaseBookOrderDispatchLockSafely,
  renewBookOrderDispatchLock
} from './book-order-lock.js';
import {
  buildBookOrderMessage,
  cancelledOrderItemIndexes,
  loadOrderIdentityRoster,
  loadOrderItemCancellationRows,
  loadOrderSnapshotRows,
  MAX_BOOK_ORDER_MESSAGE_BYTES,
  verifyOrderTaskSnapshot,
  verifyOrderTaskSnapshotRows
} from './book-order-create.js';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SOLAPI_SEND_URL = 'https://api.solapi.com/messages/v4/send-many/detail';
const SOLAPI_LIST_URL = 'https://api.solapi.com/messages/v4/list';
const SOLAPI_TIMEOUT_MS = 8000;
const MAX_PROVIDER_RESPONSE_BYTES = 64 * 1024;
const MAX_STATUS_RESPONSE_BYTES = 128 * 1024;
const STATUS_REFRESH_LIMIT = 90;
const STATUS_REFRESH_CHUNK_SIZE = 20;
const QUEUED_STATUS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CARRIER_STATUS_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const GLOBAL_DAILY_LIMIT = 30;
const SAMPLE_RECIPIENT_SLOT = 'TEST-SMS-001';
const SAMPLE_IDEMPOTENCY_VERSION = 'BOOK_ORDER_SAMPLE_V1';
const SAMPLE_TASK_PREFIX = 'sample:book-order:';
const SAMPLE_VENDOR_NAME = '__BOOK_ORDER_SAMPLE__';
const SAMPLE_ITEMS = [{ title: '교재 주문 발송 경로 점검 (실제 주문 아님)', qty: '1권' }];
const REJECTED_RETRY_VERSION = 'BOOK_ORDER_REJECTED_RETRY_V1';
const MANUAL_PHONE_ORDERED_CODE = 'MANUAL_PHONE_ORDERED';
const SANGHYUNG_VENDOR_KEY = '상형출판사';
const ALLOWED_REQUEST_KEYS = new Set(['app', 'auth', 'taskId', 'action', 'selectedTaskIds', 'titleCorrection']);
const ALLOWED_AUTH_KEYS = new Set(['mode', 'secret', 'id', 'token']);
const FORBIDDEN_REQUEST_KEYS = /(?:phone|^to$|^from$|message|recipient|vendor)/i;

function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bytesToHex(value) {
  return Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value) {
  const encoded = new TextEncoder().encode(String(value == null ? '' : value));
  return bytesToHex(await crypto.subtle.digest('SHA-256', encoded));
}

async function buildSolapiAuthorization(apiKey, apiSecret, date, salt) {
  const requestDate = String(date || new Date().toISOString());
  const requestSalt = String(salt || crypto.randomUUID());
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(String(apiSecret || '')),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const signature = bytesToHex(await crypto.subtle.sign(
    'HMAC', key, new TextEncoder().encode(requestDate + requestSalt)
  ));
  return 'HMAC-SHA256 apiKey=' + apiKey + ', date=' + requestDate +
    ', salt=' + requestSalt + ', signature=' + signature;
}

function normalizedDigits(value) {
  return String(value || '').replace(/[\s()-]/g, '');
}

function validateRequestShape(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '요청 형식을 확인해 주세요';
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_REQUEST_KEYS.test(key) || !ALLOWED_REQUEST_KEYS.has(key)) {
      return '거래처 번호나 문자 내용은 요청에서 지정할 수 없습니다';
    }
  }
  if (!body.auth || typeof body.auth !== 'object' || Array.isArray(body.auth)) return '인증 정보를 확인해 주세요';
  for (const key of Object.keys(body.auth)) {
    if (FORBIDDEN_REQUEST_KEYS.test(key) || !ALLOWED_AUTH_KEYS.has(key)) {
      return '거래처 번호나 문자 내용은 요청에서 지정할 수 없습니다';
    }
  }
  return null;
}

function solapiConfiguration(env) {
  if (!env.SOLAPI_API_KEY || !env.SOLAPI_API_SECRET || !env.SOLAPI_SENDER_NUMBER) return null;
  const apiKey = String(env.SOLAPI_API_KEY).trim();
  const apiSecret = String(env.SOLAPI_API_SECRET).trim();
  const sender = normalizedDigits(env.SOLAPI_SENDER_NUMBER);
  if (!apiKey || !apiSecret || !/^\d{8,12}$/.test(sender)) return null;
  return { apiKey, apiSecret, sender };
}

/** 코드가 배포돼도 실제 거래처 발송은 명시 스위치까지 갖춰져야만 켜진다 */
function sendConfiguration(env) {
  return safeEqual(env.WB_BOOK_ORDER_SEND_ENABLED, 'true') ? solapiConfiguration(env) : null;
}

/** 본인 샘플은 거래처 발송 스위치와 분리하고, 고정된 테스트 수신처만 허용한다. */
function sampleSendConfiguration(env) {
  if (!safeEqual(env.WB_SEND_MODE, 'test') ||
      !safeEqual(env.WB_TEST_RECIPIENT_ID, SAMPLE_RECIPIENT_SLOT) ||
      !safeEqual(env.WB_ACTUAL_TEST_SEND_APPROVED, 'true') ||
      !safeEqual(env.WB_BOOK_ORDER_SAMPLE_ENABLED, 'true')) return null;
  const config = solapiConfiguration(env);
  const recipient = normalizedDigits(env.SOLAPI_TEST_RECIPIENT_PHONE);
  return config && /^01[016789]\d{7,8}$/.test(recipient) ? { ...config, recipient } : null;
}

function kstDate(ms) {
  return new Date((Number(ms) || Date.now()) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function isRetryCronWindow(ms) {
  const value = Number(ms);
  const shifted = new Date((Number.isFinite(value) ? value : Date.now()) + 9 * 60 * 60 * 1000);
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  return minutes >= 19 * 60 + 45 && minutes <= 20 * 60 + 30;
}

function canOperateBookOrder(auth) {
  const rootAdmin = auth && auth.scope === 'all' && !auth.role && !auth.id && !auth.device;
  const manager = auth && auth.scope === 'all' && auth.role === 'manager' &&
    SAFE_ID.test(String(auth.id || '')) && !auth.device;
  return !!(rootAdmin || manager);
}

/** 거래처 전화번호는 앱이 절대 못 정한다 — 서버 비밀키(BOOK_VENDOR_PHONES, JSON)에서만 찾는다 */
function vendorPhone(env, vendorName) {
  if (vendorName === SANGHYUNG_VENDOR_KEY && env.BOOK_VENDOR_PHONE_SANGHYUNG !== undefined) {
    // 전용 값을 잘못 넣었을 때 과거 공용 번호로 조용히 발송하지 않도록 fail-closed 한다.
    const overridePhone = normalizedDigits(env.BOOK_VENDOR_PHONE_SANGHYUNG);
    return /^01[016789]\d{7,8}$/.test(overridePhone) ? overridePhone : null;
  }
  let map;
  try { map = JSON.parse(env.BOOK_VENDOR_PHONES || '{}'); }
  catch (error) { return null; }
  if (!map || typeof map !== 'object') return null;
  const raw = map[vendorName];
  const phone = normalizedDigits(raw);
  return /^01[016789]\d{7,8}$/.test(phone) ? phone : null;
}

async function loadOrderTask(env, app, taskId, auth) {
  const row = await env.DB.prepare('SELECT owner, data FROM tasks WHERE app=? AND id=? LIMIT 1')
    .bind(app, taskId).first();
  if (!row) return { error: '주문 지시서를 찾을 수 없습니다', status: 404 };
  let data;
  try { data = JSON.parse(row.data || '{}'); } catch (error) { return { error: '지시서 데이터가 올바르지 않습니다', status: 409 }; }
  if (data.deleted) return { error: '삭제된 지시서입니다', status: 409 };
  if (!String(data.title || '').startsWith('[주문] ')) return { error: '교재 주문 지시서가 아닙니다', status: 409 };
  if (data.orderDelivery !== 'scheduled_batch_v1') {
    return { error: '자동 문자 주문 대상이 아닙니다', status: 409, code: 'ORDER_DELIVERY_UNSUPPORTED' };
  }
  const identity = await verifyOrderTaskSnapshot(env, app, taskId, row.owner, data);
  if (identity.sealed && !identity.valid) {
    return { error: '봉인된 주문 내용과 현재 원생 정체성이 일치하지 않습니다', status: 409,
      code: identity.code || 'ORDER_IDENTITY_MISMATCH' };
  }
  const vendorName = String(data.orderVendor || '').trim();
  const cancellations = await loadOrderItemCancellationRows(env, app, taskId);
  const cancelledIndexes = cancelledOrderItemIndexes(cancellations, taskId);
  const items = Array.isArray(data.orderItems) ? data.orderItems : [];
  const cleanItems = items
    .map((it, itemIndex) => cancelledIndexes.has(itemIndex) ? null : ({
      title: String((it && it.title) || '').trim(), qty: String((it && it.qty) || '').trim()
    }))
    .filter(Boolean)
    .filter(it => it.title);
  if (!vendorName || !cleanItems.length) {
    return { error: '이 지시서에는 자동 발송용 주문 정보(거래처·교재 목록)가 없습니다', status: 409 };
  }
  if (auth.scope === 'own' && row.owner !== auth.id) {
    return { error: '본인에게 배정된 주문만 발송할 수 있습니다', status: 403 };
  }
  return { vendorName, items: cleanItems, owner: row.owner, sealed: identity.sealed };
}

function safeProviderId(value) {
  const text = String(value || '');
  return /^[A-Za-z0-9_-]{1,128}$/.test(text) ? text : null;
}
function safeProviderStatus(value) {
  const text = String(value || '');
  return /^\d{1,16}$/.test(text) ? text : null;
}

function providerOutcome(response, payload) {
  if (!response.ok) {
    const rawCode = String(payload && (payload.errorCode || payload.statusCode) || '');
    const safeCode = rawCode.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40).toUpperCase();
    return response.status >= 500
      ? { status: 'unknown', errorCode: 'SOLAPI_HTTP_' + response.status + (safeCode ? '_' + safeCode : '') }
      : { status: 'rejected', errorCode: 'SOLAPI_HTTP_' + response.status + (safeCode ? '_' + safeCode : '') };
  }
  const groupId = safeProviderId(payload && payload.groupInfo && payload.groupInfo.groupId);
  const failed = payload && Array.isArray(payload.failedMessageList) ? payload.failedMessageList[0] : null;
  if (failed) {
    const messageId = safeProviderId(failed.messageId);
    const statusCode = safeProviderStatus(failed.statusCode);
    const provider = groupId && messageId && statusCode ? { groupId, messageId, statusCode } : undefined;
    return {
      status: 'rejected',
      provider,
      errorCode: 'SOLAPI_STATUS_' + (statusCode || 'REJECTED')
    };
  }
  const message = payload && Array.isArray(payload.messageList) ? payload.messageList[0] : null;
  const messageId = safeProviderId(message && message.messageId);
  const statusCode = safeProviderStatus(message && message.statusCode);
  if (!groupId || !messageId || !statusCode) return { status: 'unknown', errorCode: 'SOLAPI_AMBIGUOUS_RESPONSE' };
  const provider = { groupId, messageId, statusCode };
  if (statusCode === '2000' || statusCode === '3000' || statusCode === '4000') return { status: 'accepted', provider };
  return { status: 'rejected', provider, errorCode: 'SOLAPI_STATUS_' + statusCode };
}

function responseStatusFor(status) {
  if (status === 'accepted') return 200;
  if (status === 'rejected') return 502;
  return 202;
}

function publicResult(row, idempotent) {
  const sample = String(row.task_id || '').startsWith(SAMPLE_TASK_PREFIX);
  return {
    ok: row.status !== 'rejected',
    idempotent: !!idempotent,
    ...(sample
      ? { sample: true, recipientLabel: '원장님 본인' }
      : { vendorName: row.vendor_name }),
    itemCount: Number(row.item_count) || 0,
    send: {
      sendId: row.send_id,
      status: row.status,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      errorCode: row.safe_error_code || undefined
    }
  };
}

async function findByIdempotency(env, app, idempotencyKey) {
  return await env.DB.prepare('SELECT * FROM book_order_sends WHERE app=? AND idempotency_key=? LIMIT 1')
    .bind(app, idempotencyKey).first();
}

async function findBatchSendForTask(env, app, taskId) {
  return await env.DB.prepare(
    'SELECT s.* FROM book_order_batch_items i JOIN book_order_sends s ON s.app=i.app AND s.send_id=i.send_id ' +
    'WHERE i.app=? AND i.task_id=? LIMIT 1'
  ).bind(app, taskId).first();
}

async function unsafeOrphanBatchSend(env, app) {
  return env.DB.prepare(
    'SELECT status FROM book_order_sends send WHERE send.app=? ' +
    "AND (send.task_id LIKE 'batch_%' OR send.task_id LIKE 'retry_%') " +
    "AND send.status IN ('reserved','dispatching','accepted','unknown') " +
    'AND NOT EXISTS (SELECT 1 FROM book_order_batch_items item ' +
      'WHERE item.app=send.app AND item.send_id=send.send_id) LIMIT 1'
  ).bind(app).first();
}

async function preDispatchReservedBatchSend(env, app) {
  return env.DB.prepare(
    "SELECT 1 AS found FROM book_order_sends send WHERE send.app=? AND send.status='reserved' " +
    'AND send.dispatch_started_at IS NULL AND EXISTS (' +
      'SELECT 1 FROM book_order_batch_items item WHERE item.app=send.app AND item.send_id=send.send_id) LIMIT 1'
  ).bind(app).first();
}

function taskBoundaryChunks(vendorName, entries) {
  const chunks = [];
  let current = { taskIds: [], items: [] };
  for (const entry of entries) {
    const singleBytes = new TextEncoder().encode(buildBookOrderMessage(vendorName, entry.items)).byteLength;
    if (singleBytes > MAX_BOOK_ORDER_MESSAGE_BYTES) return null;
    const combined = [...current.items, ...entry.items];
    if (current.taskIds.length &&
        new TextEncoder().encode(buildBookOrderMessage(vendorName, combined)).byteLength >
          MAX_BOOK_ORDER_MESSAGE_BYTES) {
      chunks.push(current);
      current = { taskIds: [], items: [] };
    }
    current.taskIds.push(entry.taskId);
    current.items.push(...entry.items);
  }
  if (current.taskIds.length) chunks.push(current);
  return chunks;
}

async function updateLedger(env, app, sendId, status, provider, safeErrorCode, now) {
  const result = await env.DB.prepare(
    'UPDATE book_order_sends SET status=?, provider_group_id=?, provider_message_id=?, ' +
    'provider_status_code=?, safe_error_code=?, updated_at=? ' +
    "WHERE app=? AND send_id=? AND status='dispatching'"
  ).bind(
    status, provider && provider.groupId || null, provider && provider.messageId || null,
    provider && provider.statusCode || null, safeErrorCode || null, now, app, sendId
  ).run();
  return Number(result && result.meta && result.meta.changes || 0) === 1;
}

async function dispatchOrderMessage(env, app, taskId, vendorName, items, batchTaskIds, origin, json, mode, titleCorrection = null) {
  const sample = mode === 'sample';
  const config = sample ? sampleSendConfiguration(env) : sendConfiguration(env);
  if (!config) {
    return sample
      ? json({ ok: false, code: 'SAMPLE_SEND_DISABLED', error: '본인 샘플 발송 설정이 완전하지 않아 차단했습니다' }, 503, origin)
      : json({ ok: false, code: 'SEND_DISABLED', error: '교재 주문 자동 발송이 아직 켜져 있지 않습니다' }, 503, origin);
  }
  const phone = sample ? config.recipient : vendorPhone(env, vendorName);
  if (!phone) {
    return json({
      ok: false, code: 'VENDOR_PHONE_MISSING',
      error: '"' + vendorName + '" 거래처 번호가 등록되지 않았습니다 — 문자 앱으로 직접 보내주세요'
    }, 409, origin);
  }

  const messageText = (sample ? '[테스트 발송 · 실제 주문 아님]\n' : '') + buildBookOrderMessage(vendorName, items);
  if (!bookOrderMessageFitsEucKr(messageText)) {
    return json({ ok: false, code: 'BOOK_ORDER_UNSUPPORTED_CHARACTER',
      error: '교재 주문 문자에 발송할 수 없는 문자가 있습니다. 교재명을 확인해 주세요' }, 422, origin);
  }
  if (new TextEncoder().encode(messageText).byteLength > MAX_BOOK_ORDER_MESSAGE_BYTES) {
    return json({ ok: false, error: '주문 목록이 너무 많아 문자 한 통에 안 들어갑니다 — 나눠서 주문해 주세요' }, 413, origin);
  }
  const messageHash = await sha256Hex(messageText);
  const idempotencyKey = await sha256Hex((sample
    ? [app, SAMPLE_IDEMPOTENCY_VERSION, taskId, SAMPLE_RECIPIENT_SLOT]
    : [app, taskId, phone, messageHash]).join('\u001f'));
  const sendId = (sample ? 'boss_' : 'bos_') + idempotencyKey.slice(0, 48);
  const now = Date.now();

  const insertSend = env.DB.prepare(
    'INSERT OR IGNORE INTO book_order_sends ' +
    '(app,send_id,idempotency_key,task_id,vendor_name,item_count,message_hash,status,created_at,updated_at) ' +
    "SELECT ?,?,?,?,?,?,?,'reserved',?,? " +
    "WHERE ?=1 OR (SELECT COUNT(*) FROM book_order_sends WHERE app=? AND created_at > ? AND task_id NOT LIKE ?) < " +
      GLOBAL_DAILY_LIMIT
  ).bind(
    app, sendId, idempotencyKey, taskId, vendorName, items.length, messageHash, now, now,
    sample ? 1 : 0, app, now - 24 * 60 * 60 * 1000, SAMPLE_TASK_PREFIX + '%'
  );
  let inserted;
  try {
    if (batchTaskIds.length) {
      const mappingTaskIds = [...new Set(batchTaskIds.map(String))].sort();
      const mappings = env.DB.prepare(
        'INSERT INTO book_order_batch_items(app,task_id,send_id,created_at) ' +
        'SELECT ?,CAST(value AS TEXT),?,? FROM json_each(?) WHERE EXISTS (' +
          'SELECT 1 FROM book_order_sends WHERE app=? AND send_id=?) ' +
        (mode === 'retry'
          ? 'ON CONFLICT(app,task_id) DO UPDATE SET send_id=excluded.send_id,created_at=excluded.created_at'
          : '')
      ).bind(app, sendId, now, JSON.stringify(mappingTaskIds), app, sendId);
      const statements = [insertSend, mappings];
      if (titleCorrection) {
        statements.push(env.DB.prepare(
          'INSERT INTO book_order_title_corrections(app,task_id,item_index,original_title,corrected_title,send_id,created_at) ' +
          'SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM book_order_sends WHERE app=? AND send_id=?)'
        ).bind(app, titleCorrection.taskId, titleCorrection.itemIndex, titleCorrection.expectedTitle,
          titleCorrection.title, sendId, now, app, sendId));
      }
      [inserted] = await env.DB.batch(statements);
    } else {
      inserted = await insertSend.run();
    }
  } catch (error) {
    return json({ ok: false, code: 'ORDER_MAPPING_CONFLICT',
      error: '주문 발송 원장 연결을 확인해 주세요' }, 409, origin);
  }

  if (Number(inserted && inserted.meta && inserted.meta.changes || 0) !== 1) {
    const existing = await findByIdempotency(env, app, idempotencyKey);
    if (existing) {
      if (batchTaskIds.length) {
        const mapped = await env.DB.prepare(
          'SELECT task_id FROM book_order_batch_items WHERE app=? AND send_id=? ORDER BY task_id'
        ).bind(app, existing.send_id).all();
        const actual = (mapped.results || []).map(row => String(row.task_id)).sort();
        const expected = [...batchTaskIds].map(String).sort();
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          return json({ ok: false, code: 'ORDER_MAPPING_CONFLICT',
            error: '주문 발송 원장 연결을 확인해 주세요' }, 409, origin);
        }
      }
      return json(publicResult(existing, true), responseStatusFor(existing.status), origin);
    }
    return json({ ok: false, code: 'DAILY_SEND_LIMIT', error: '오늘 발송 한도에 도달했습니다', vendorName }, 429, origin);
  }

  const dispatchAt = Date.now();
  const dispatch = await env.DB.prepare(
    "UPDATE book_order_sends SET status='dispatching', dispatch_started_at=?, updated_at=? " +
    "WHERE app=? AND send_id=? AND status='reserved'"
  ).bind(dispatchAt, dispatchAt, app, sendId).run();
  if (Number(dispatch && dispatch.meta && dispatch.meta.changes || 0) !== 1) {
    const existing = await findByIdempotency(env, app, idempotencyKey);
    if (existing) return json(publicResult(existing, true), responseStatusFor(existing.status), origin);
    return json({ ok: false, code: 'SEND_STATE_CONFLICT', error: '발송 상태를 확인해 주세요' }, 409, origin);
  }

  const authorization = await buildSolapiAuthorization(config.apiKey, config.apiSecret);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SOLAPI_TIMEOUT_MS);
  let response;
  let raw;
  try {
    response = await fetch(SOLAPI_SEND_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=utf-8', Authorization: authorization },
      body: JSON.stringify({
        messages: [{
          to: phone, from: config.sender, text: messageText, type: 'LMS', subject: 'WB 교재 주문',
          autoTypeDetect: false, customFields: { wbSendId: sendId }
        }],
        strict: true, allowDuplicates: false, showMessageList: true
      }),
      signal: controller.signal
    });
    raw = await response.text();
  } catch (error) {
    clearTimeout(timeout);
    const code = controller.signal.aborted ? 'SOLAPI_TIMEOUT' : 'SOLAPI_NETWORK';
    await updateLedger(env, app, sendId, 'unknown', null, code, Date.now());
    const row = await findByIdempotency(env, app, idempotencyKey);
    return json(publicResult(row || {
      app, send_id: sendId, task_id: taskId, vendor_name: vendorName, item_count: items.length,
      status: 'unknown', safe_error_code: code, created_at: now, updated_at: Date.now()
    }, false), 202, origin);
  }
  clearTimeout(timeout);

  let outcome;
  try {
    if (new TextEncoder().encode(raw).byteLength > MAX_PROVIDER_RESPONSE_BYTES) {
      outcome = { status: 'unknown', errorCode: 'SOLAPI_RESPONSE_TOO_LARGE' };
    } else {
      const payload = raw ? JSON.parse(raw) : {};
      outcome = providerOutcome(response, payload);
    }
  } catch (error) {
    outcome = { status: 'unknown', errorCode: 'SOLAPI_INVALID_RESPONSE' };
  }

  await updateLedger(env, app, sendId, outcome.status, outcome.provider, outcome.errorCode, Date.now());
  const finalRow = await findByIdempotency(env, app, idempotencyKey);
  return json(publicResult(finalRow || {
    app, send_id: sendId, task_id: taskId, vendor_name: vendorName, item_count: items.length,
    status: outcome.status, safe_error_code: outcome.errorCode, created_at: now, updated_at: Date.now()
  }, false), responseStatusFor(outcome.status), origin);
}

/**
 * 현재 mapping이 rejected인 예약 주문만 서버에서 다시 모은다.
 * accepted/unknown/reserved/dispatching 이력이 하나라도 있으면 fail-closed로 제외한다.
 * 날짜+거래처+task 집합으로 멱등키를 고정해 같은 날 반복 클릭도 실제 재발송하지 않는다.
 */
async function retryRejectedBookOrders(env, app, origin, json, selectedTaskIds, titleCorrection) {
  const now = Date.now();
  if (isRetryCronWindow(now)) {
    return json({
      ok: false,
      code: 'RETRY_CRON_WINDOW',
      error: '20:00 예약 발송과 겹치지 않도록 20:30 이후 다시 시도해 주세요'
    }, 409, origin);
  }
  const lock = await acquireBookOrderDispatchLock(env, app, 'retry', now);
  if (!lock) {
    return json({
      ok: false,
      code: 'BOOK_ORDER_SEND_BUSY',
      error: '교재 주문 발송이 이미 진행 중입니다. 잠시 후 다시 확인해 주세요'
    }, 409, origin);
  }
  try {
    return await retryRejectedBookOrdersLocked(env, app, origin, json, now, lock, selectedTaskIds, titleCorrection);
  } finally {
    await releaseBookOrderDispatchLockSafely(env, app, lock);
  }
}

async function retryRejectedBookOrdersLocked(env, app, origin, json, now, lock, selectedTaskIds, titleCorrection) {
  if (await unsafeOrphanBatchSend(env, app)) {
    return json({ ok: false, code: 'BOOK_ORDER_LEDGER_PARTIAL',
      error: '발송 중인 주문 원장을 먼저 확인해 주세요' }, 409, origin);
  }
  if (await preDispatchReservedBatchSend(env, app)) {
    return json({ ok: false, code: 'BOOK_ORDER_SEND_RESERVED',
      error: '발송 전 예약 상태의 주문 원장을 먼저 확인해 주세요' }, 409, origin);
  }
  const retryDate = kstDate(now).replace(/-/g, '');
  // 취소 확인 이후 원 주문을 재발송하지 않는다. 새 주문처 재주문은 새 주문 ID다.
  const cancelledResult = await env.DB.prepare('SELECT DISTINCT task_id FROM book_order_received_student_cancellations WHERE app=?').bind(app).all();
  const cancelledTasks = new Set((cancelledResult.results || []).map(row => String(row.task_id)));
  const retryPrefix = 'retry_' + retryDate + '_';

  const alreadyRetried = await env.DB.prepare(
    "SELECT failed.send_id,failed.task_id,failed.vendor_name,failed.item_count,failed.status," +
      "failed.safe_error_code,failed.created_at,failed.updated_at,COUNT(i.task_id) AS task_count " +
    "FROM book_order_batch_items i JOIN book_order_sends failed " +
      "ON failed.app=i.app AND failed.send_id=i.send_id " +
    "WHERE i.app=? AND failed.status='rejected' AND failed.task_id LIKE ? " +
    "GROUP BY failed.send_id,failed.task_id,failed.vendor_name,failed.item_count,failed.status," +
      "failed.safe_error_code,failed.created_at,failed.updated_at " +
    'ORDER BY failed.created_at,failed.send_id'
  ).bind(app, retryPrefix + '%').all();
  const alreadyResults = (alreadyRetried.results || []).map(row => ({
    vendorName: row.vendor_name,
    taskCount: Number(row.task_count) || 0,
    itemCount: Number(row.item_count) || 0,
    idempotent: true,
    status: 'rejected',
    errorCode: row.safe_error_code || undefined,
    sendId: row.send_id
  }));

  const selected = await env.DB.prepare(
    "SELECT DISTINCT t.id,t.owner,t.data FROM book_order_batch_items i " +
    "JOIN book_order_sends failed ON failed.app=i.app AND failed.send_id=i.send_id " +
    "JOIN tasks t ON t.app=i.app AND t.id=i.task_id " +
    "WHERE i.app=? AND failed.status='rejected' " +
    "AND COALESCE(failed.safe_error_code,'')<>? " +
    "AND failed.task_id NOT LIKE ? " +
    "AND NOT EXISTS (SELECT 1 FROM book_order_sends active " +
      "WHERE active.app=i.app AND active.task_id=i.task_id " +
      "AND active.status IN ('reserved','dispatching','accepted','unknown')) " +
    "AND (? IS NULL OR t.id IN (SELECT value FROM json_each(?))) " +
    'ORDER BY t.updated_at,t.id LIMIT 2000'
  ).bind(app, MANUAL_PHONE_ORDERED_CODE, retryPrefix + '%',
    selectedTaskIds ? JSON.stringify(selectedTaskIds) : null, JSON.stringify(selectedTaskIds || [])).all();

  const [snapshotRows, itemCancellationRows, titleRows] = await Promise.all([
    loadOrderSnapshotRows(env, app),
    loadOrderItemCancellationRows(env, app),
    env.DB.prepare('SELECT task_id,item_index,corrected_title FROM book_order_title_corrections WHERE app=? ORDER BY created_at,send_id').bind(app).all()
  ]);
  const correctedTitles = new Map((titleRows.results || []).map(row => [row.task_id + '|' + row.item_index, row.corrected_title]));
  const identityRoster = snapshotRows.length ? (await loadOrderIdentityRoster(env, app) || false) : null;
  const groups = new Map();
  let identityFailures = 0;
  let correctionApplied = false;
  const cutoff = now;
  for (const row of selected.results || []) {
    if (cancelledTasks.has(String(row.id))) continue;
    let task;
    try { task = JSON.parse(row.data || '{}'); } catch (error) { continue; }
    if (task.deleted || task.orderDelivery !== 'scheduled_batch_v1' || Number(task.createdAt) > cutoff) continue;
    const cancelledIndexes = cancelledOrderItemIndexes(itemCancellationRows, row.id);
    const identity = await verifyOrderTaskSnapshotRows(
      row.id, row.owner, task, snapshotRows, identityRoster, now, true, cancelledIndexes
    );
    if (identity.sealed && !identity.valid) { identityFailures++; continue; }
    const vendorName = String(task.orderVendor || '').trim();
    const items = (Array.isArray(task.orderItems) ? task.orderItems : [])
      .map((item, itemIndex) => {
        if (cancelledIndexes.has(itemIndex)) return null;
        let title = correctedTitles.get(row.id + '|' + itemIndex) || String((item && item.title) || '').trim();
        if (titleCorrection?.taskId === row.id && titleCorrection.itemIndex === itemIndex &&
            identity.sealed && title === titleCorrection.expectedTitle) {
          title = titleCorrection.title;
          correctionApplied = true;
        }
        return { title, qty: String((item && item.qty) || '').trim() };
      })
      .filter(Boolean)
      .filter(item => item.title);
    if (!vendorName || !items.length) continue;
    if (!groups.has(vendorName)) groups.set(vendorName, []);
    groups.get(vendorName).push({ taskId: row.id, items });
  }

  if (titleCorrection && !correctionApplied) {
    return json({ ok: false, code: 'ORDER_TITLE_CHANGED',
      error: '정정할 교재와 변경 전 이름을 다시 확인해 주세요' }, 409, origin);
  }
  if (selectedTaskIds && (groups.size !== 1 || [...groups.values()][0].length !== selectedTaskIds.length)) {
    return json({ ok: false, code: 'RETRY_SELECTION_CHANGED',
      error: '선택한 주문 모두가 같은 거래처의 재발송 가능 상태인지 확인해 주세요' }, 409, origin);
  }
  if (!groups.size) {
    if (identityFailures) {
      return json({ ok: false, code: 'ORDER_IDENTITY_MISMATCH',
        error: '봉인된 주문의 학생 또는 교재 정체성을 확인해 주세요', action: 'retry-rejected', results: [] }, 409, origin);
    }
    if (alreadyResults.length) {
      return json({
        ok: false,
        code: 'ALREADY_RETRIED_TODAY',
        error: '오늘 이미 재시도했지만 거절되었습니다. 다음날 다시 시도해 주세요',
        action: 'retry-rejected',
        results: alreadyResults
      }, 502, origin);
    }
    return json({ ok: true, idempotent: true, action: 'retry-rejected', results: [] }, 200, origin);
  }
  if (!sendConfiguration(env)) {
    return json({ ok: false, code: 'SEND_DISABLED', error: '교재 주문 자동 발송이 아직 켜져 있지 않습니다' }, 503, origin);
  }

  const previews = [];
  for (const [vendorName, entries] of groups) {
    if (!vendorPhone(env, vendorName)) {
      return json({ ok: false, code: 'VENDOR_PHONE_MISSING', error: '거래처 번호 등록을 먼저 확인해 주세요' }, 409, origin);
    }
    const chunks = taskBoundaryChunks(vendorName, entries);
    if (!chunks || (selectedTaskIds && chunks.length !== 1)) {
      return json({ ok: false, code: 'MESSAGE_TOO_LARGE', error: '주문 목록이 너무 많아 문자 한 통에 안 들어갑니다' }, 413, origin);
    }
    for (const chunk of chunks) previews.push({ vendorName, chunk,
      taskCount: chunk.taskIds.length, itemCount: chunk.items.length,
      messageBytes: new TextEncoder().encode(buildBookOrderMessage(vendorName, chunk.items)).byteLength });
  }

  const recent = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM book_order_sends WHERE app=? AND created_at>? AND task_id NOT LIKE ?"
  ).bind(app, now - 24 * 60 * 60 * 1000, SAMPLE_TASK_PREFIX + '%').first();
  const available = Math.max(0, GLOBAL_DAILY_LIMIT - (Number(recent && recent.count) || 0));
  if (!available) {
    return json({ ok: false, code: 'DAILY_SEND_LIMIT', error: '오늘 발송 한도에 도달했습니다' }, 429, origin);
  }
  const runnable = previews.slice(0, available);
  const deferred = previews.slice(available);

  const results = selectedTaskIds ? [] : alreadyResults.slice();
  if (identityFailures) results.push({ taskCount: identityFailures, itemCount: 0,
    idempotent: false, status: 'ORDER_IDENTITY_MISMATCH' });
  for (let i = 0; i < runnable.length; i++) {
    const preview = runnable[i];
    const group = preview.chunk;
    if (!await renewBookOrderDispatchLock(env, app, lock, Date.now())) {
      results.push({ ...preview, idempotent: false, status: 'BOOK_ORDER_SEND_BUSY' });
      break;
    }
    const taskIds = group.taskIds.slice().sort();
    const key = await sha256Hex([REJECTED_RETRY_VERSION, retryDate, preview.vendorName, ...taskIds].join('\u001f'));
    const retryBatchId = 'retry_' + retryDate + '_' + key.slice(0, 40);
    const response = await dispatchOrderMessage(
      env, app, retryBatchId, preview.vendorName, group.items, taskIds, origin, json, 'retry', titleCorrection
    );
    const result = await response.json();
    const { chunk, ...safePreview } = preview;
    results.push({ ...safePreview, idempotent: !!result.idempotent,
      status: result && result.send && result.send.status || result.code || 'failed' });
  }
  if (deferred.length) results.push({ taskCount: deferred.reduce((sum, item) => sum + item.taskCount, 0),
    itemCount: deferred.reduce((sum, item) => sum + item.itemCount, 0), idempotent: false,
    status: 'DAILY_SEND_LIMIT' });

  const rejected = results.some(result => result.status === 'rejected');
  const uncertain = results.some(result => result.status !== 'accepted' && result.status !== 'rejected');
  return json({ ok: !rejected && !uncertain,
    ...(deferred.length ? {
      code: 'DAILY_SEND_LIMIT',
      error: '오늘 발송 한도까지 처리했습니다. 남은 거절 주문은 다음날 재시도해 주세요'
    } : !selectedTaskIds && alreadyResults.length ? {
      code: 'ALREADY_RETRIED_TODAY',
      error: '오늘 이미 재시도했지만 거절된 주문은 다음날 다시 시도해 주세요'
    } : {}), action: 'retry-rejected', results },
    deferred.length ? 429 : rejected ? 502 : uncertain ? 202 : 200, origin);
}

export async function handleBookOrderSend(env, app, body, origin, auth, json) {
  if (app !== 'task') return json({ ok: false, error: '교재 주문 발송은 task 앱에서만 사용할 수 있습니다' }, 400, origin);
  const shapeError = validateRequestShape(body);
  if (shapeError) return json({ ok: false, error: shapeError }, 400, origin);

  const selectedTaskIds = body.selectedTaskIds;
  if (selectedTaskIds !== undefined && (body.action !== 'retry-rejected' ||
      !Array.isArray(selectedTaskIds) || !selectedTaskIds.length || selectedTaskIds.length > 50 ||
      selectedTaskIds.some(id => typeof id !== 'string' || !SAFE_ID.test(id)) ||
      new Set(selectedTaskIds).size !== selectedTaskIds.length)) {
    return json({ ok: false, code: 'INVALID_RETRY_SELECTION',
      error: '재발송할 주문을 다시 선택해 주세요' }, 400, origin);
  }
  const titleCorrection = body.titleCorrection;
  if (titleCorrection !== undefined && (
      !selectedTaskIds || !titleCorrection || typeof titleCorrection !== 'object' ||
      Object.keys(titleCorrection).length !== 4 || !selectedTaskIds.includes(titleCorrection.taskId) ||
      !Number.isSafeInteger(titleCorrection.itemIndex) || titleCorrection.itemIndex < 0 ||
      typeof titleCorrection.expectedTitle !== 'string' || !titleCorrection.expectedTitle.trim() ||
      titleCorrection.expectedTitle.length > 160 ||
      typeof titleCorrection.title !== 'string' || !titleCorrection.title.trim() ||
      titleCorrection.title !== titleCorrection.title.trim() || titleCorrection.title.length > 160 ||
      titleCorrection.title === titleCorrection.expectedTitle ||
      /[\x00-\x1f\x7f]/.test(titleCorrection.title) || !bookOrderMessageFitsEucKr(titleCorrection.title))) {
    return json({ ok: false, code: 'INVALID_ORDER_TITLE_CORRECTION',
      error: '선택 주문의 교재 번호와 변경 전후 교재명을 확인해 주세요' }, 400, origin);
  }
  if (body.action === 'monitor' || body.action === 'check-status') {
    if (!canOperateBookOrder(auth) || body.taskId != null) {
      return json({ ok: false, error: '승인된 관리 담당 인증이 필요합니다' }, 403, origin);
    }
    if (body.action === 'check-status') {
      const result = await handleScheduledBookOrderStatusRefresh(env, Date.now(), true);
      if (result.requested === undefined) return json(result, 503, origin);
      return json({ ...result, ok: true, partial: !result.ok }, 200, origin);
    }
    const lastRun = await env.DB.prepare(
      'SELECT scheduled_at,finished_at,result FROM book_order_cron_runs ORDER BY scheduled_at DESC LIMIT 1'
    ).first();
    return json({ ok: true, lastRun }, 200, origin);
  }
  if (body.action != null) {
    if (body.taskId != null || (body.action !== 'sample' && body.action !== 'retry-rejected')) {
      return json({ ok: false, error: '지원하는 발송 action만 지정해 주세요' }, 400, origin);
    }
    if (!canOperateBookOrder(auth)) {
      return json({ ok: false, error: '원장 또는 승인된 관리 담당 인증이 필요합니다' }, 403, origin);
    }
    if (body.action === 'retry-rejected') return await retryRejectedBookOrders(env, app, origin, json, selectedTaskIds, titleCorrection);
    const sampleTaskId = SAMPLE_TASK_PREFIX + kstDate();
    return await dispatchOrderMessage(
      env, app, sampleTaskId, SAMPLE_VENDOR_NAME, SAMPLE_ITEMS, [], origin, json, 'sample'
    );
  }

  const taskId = String(body.taskId || '');
  if (!SAFE_ID.test(taskId)) return json({ ok: false, error: '올바른 taskId가 필요합니다' }, 400, origin);
  const lock = await acquireBookOrderDispatchLock(env, app, 'direct', Date.now());
  if (!lock) {
    return json({
      ok: false,
      code: 'BOOK_ORDER_SEND_BUSY',
      error: '교재 주문 발송이 이미 진행 중입니다. 잠시 후 다시 확인해 주세요'
    }, 409, origin);
  }
  try {
    const loaded = await loadOrderTask(env, app, taskId, auth);
    if (loaded.error) return json({ ok: false, ...(loaded.code ? { code: loaded.code } : {}), error: loaded.error }, loaded.status, origin);
    const batchSend = await findBatchSendForTask(env, app, taskId);
    if (batchSend) return json(publicResult(batchSend, true), responseStatusFor(batchSend.status), origin);
    if (loaded.sealed) {
      return json({ ok: false, code: 'ORDER_SCHEDULED_ONLY',
        error: '봉인된 주문은 20시 일괄 발송으로만 처리합니다' }, 409, origin);
    }
    return await dispatchOrderMessage(env, app, taskId, loaded.vendorName, loaded.items, [], origin, json);
  } finally {
    await releaseBookOrderDispatchLockSafely(env, app, lock);
  }
}

function providerStatusRefreshOutcome(value) {
  const statusCode = safeProviderStatus(value);
  if (!statusCode) return null;
  if (statusCode === '2000' || statusCode === '3000' || statusCode === '4000') {
    return { status: 'accepted', statusCode, errorCode: null };
  }
  return { status: 'rejected', statusCode, errorCode: 'SOLAPI_STATUS_' + statusCode };
}

function providerMessages(payload) {
  const list = payload && payload.messageList;
  const values = Array.isArray(list)
    ? list
    : list && typeof list === 'object'
      ? Object.values(list)
      : [];
  const messages = new Map();
  for (const value of values) {
    const messageId = safeProviderId(value && value.messageId);
    const groupId = safeProviderId(value && value.groupId);
    const statusCode = safeProviderStatus(value && value.statusCode);
    if (messageId && statusCode) messages.set(messageId, { messageId, groupId, statusCode });
  }
  return messages;
}

async function fetchProviderStatuses(config, messageIds) {
  const url = new URL(SOLAPI_LIST_URL);
  const safeMessageIds = [...new Set((messageIds || []).map(safeProviderId).filter(Boolean))];
  // Solapi 공식 SDK와 같이 배열은 같은 query key의 반복값으로 보낸다.
  // JSON 배열 문자열 한 값은 HTTP 200이어도 빈 messageList를 반환할 수 있다.
  for (const messageId of safeMessageIds) url.searchParams.append('messageIds', messageId);
  url.searchParams.set('limit', String(safeMessageIds.length));
  const authorization = await buildSolapiAuthorization(config.apiKey, config.apiSecret);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SOLAPI_TIMEOUT_MS);
  let response;
  let raw;
  try {
    response = await fetch(url.toString(), {
      method: 'GET', headers: { Authorization: authorization }, signal: controller.signal
    });
    raw = await response.text();
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok || new TextEncoder().encode(raw || '').byteLength > MAX_STATUS_RESPONSE_BYTES) return null;
  try { return providerMessages(raw ? JSON.parse(raw) : {}); }
  catch (error) { return null; }
}

async function updateProviderStatusCas(env, row, status, statusCode, safeErrorCode) {
  const refreshedAt = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
  const changed = await env.DB.prepare(
    'UPDATE book_order_sends SET status=?,provider_status_code=?,safe_error_code=?,updated_at=? ' +
    "WHERE app='task' AND send_id=? AND provider_message_id=? AND status=? " +
    'AND provider_status_code=? AND updated_at=? AND safe_error_code IS ?'
  ).bind(status, statusCode, safeErrorCode || null, refreshedAt, row.send_id, row.provider_message_id,
    row.status, row.provider_status_code, row.updated_at, row.safe_error_code ?? null).run();
  return Number(changed && changed.meta && changed.meta.changes || 0);
}

/**
 * 진행 중인 주문의 같은 provider messageId만 다시 조회한다.
 * 실패가 확인돼도 새 문자를 보내지 않으며, 전화 주문 완료 표식은 조회·재시도에서 제외한다.
 */
export async function handleScheduledBookOrderStatusRefresh(env, scheduledTime, manual = false) {
  const now = Number(scheduledTime) || Date.now();
  const config = solapiConfiguration(env);
  if (!config) return { ok: false, code: 'SOLAPI_STATUS_DISABLED', checked: 0, updated: 0 };
  let result;
  try {
    result = await env.DB.prepare(
      "SELECT send_id,provider_group_id,provider_message_id,provider_status_code,status,created_at,updated_at,safe_error_code " +
      "FROM book_order_sends WHERE app='task' AND status IN ('accepted','unknown') " +
      "AND provider_status_code IN ('2000','3000') AND provider_message_id IS NOT NULL " +
      (manual
        ? "AND status='unknown' AND safe_error_code IN ('SOLAPI_STATUS_STALE_2000','SOLAPI_STATUS_STALE_3000') "
        : "AND safe_error_code IS NULL ") +
      "ORDER BY created_at,send_id LIMIT ?"
    ).bind(STATUS_REFRESH_LIMIT).all();
  } catch (error) {
    return { ok: false, code: 'BOOK_ORDER_STATUS_DB', checked: 0, updated: 0 };
  }
  const rows = (result.results || []).filter(row => safeProviderId(row.provider_message_id));
  let checked = 0;
  let updated = 0;
  let providerErrors = 0;
  const outcomes = {};
  for (let start = 0; start < rows.length; start += STATUS_REFRESH_CHUNK_SIZE) {
    const chunk = rows.slice(start, start + STATUS_REFRESH_CHUNK_SIZE);
    const messages = await fetchProviderStatuses(config, chunk.map(row => String(row.provider_message_id)));
    if (!messages) { providerErrors += 1; continue; }
    for (const row of chunk) {
      const messageId = String(row.provider_message_id);
      const message = messages.get(messageId);
      const age = Math.max(0, now - Number(row.created_at || 0));
      const stale = String(row.provider_status_code) === '2000'
        ? age >= QUEUED_STATUS_MAX_AGE_MS
        : age >= CARRIER_STATUS_MAX_AGE_MS;
      if (!message) {
        if (stale && !manual) {
          checked += 1;
          updated += await updateProviderStatusCas(
            env, row, 'unknown', row.provider_status_code, 'SOLAPI_STATUS_STALE_' + row.provider_status_code
          );
        }
        continue;
      }
      const groupId = safeProviderId(message.groupId);
      if (row.provider_group_id && groupId !== String(row.provider_group_id)) continue;
      const outcome = providerStatusRefreshOutcome(message.statusCode);
      if (!outcome) continue;
      checked += 1;
      if (manual) {
        outcomes[outcome.statusCode] = (outcomes[outcome.statusCode] || 0) + 1;
        if (outcome.statusCode !== '4000' && outcome.status !== 'rejected') continue;
      }
      if (String(row.provider_status_code) === '3000' && outcome.statusCode === '2000') {
        if (age >= CARRIER_STATUS_MAX_AGE_MS) {
          updated += await updateProviderStatusCas(env, row, 'unknown', '3000', 'SOLAPI_STATUS_STALE_3000');
        }
        continue;
      }
      const outcomeStale = outcome.statusCode === '2000'
        ? age >= QUEUED_STATUS_MAX_AGE_MS
        : outcome.statusCode === '3000' && age >= CARRIER_STATUS_MAX_AGE_MS;
      if (outcomeStale) {
        updated += await updateProviderStatusCas(
          env, row, 'unknown', outcome.statusCode, 'SOLAPI_STATUS_STALE_' + outcome.statusCode
        );
        continue;
      }
      if (outcome.statusCode === String(row.provider_status_code) && outcome.status === String(row.status)) continue;
      updated += await updateProviderStatusCas(env, row, outcome.status, outcome.statusCode, outcome.errorCode);
    }
  }
  return { ok: providerErrors === 0, ...(providerErrors ? { code: 'SOLAPI_STATUS_PARTIAL' } : {}),
    checked, updated, providerErrors, ...(manual ? { requested: rows.length, outcomes } : {}) };
}

const scheduledJson = (obj, status) => new Response(JSON.stringify(obj), {
  status: status || 200,
  headers: { 'Content-Type': 'application/json;charset=utf-8' }
});

/** 매일 20:00 KST: 새 방식으로 접수된 미발송 주문을 출판사별 한 통으로 묶는다. */
export async function handleScheduledBookOrders(env, scheduledTime) {
  const cutoff = Number(scheduledTime) || Date.now();
  const lock = await acquireBookOrderDispatchLock(env, 'task', 'cron', Date.now());
  if (!lock) {
    return { ok: false, code: 'BOOK_ORDER_SEND_BUSY', cutoff, results: [] };
  }
  try {
    return await handleScheduledBookOrdersLocked(env, cutoff, lock);
  } finally {
    await releaseBookOrderDispatchLockSafely(env, 'task', lock);
  }
}

async function handleScheduledBookOrdersLocked(env, cutoff, lock) {
  if (await unsafeOrphanBatchSend(env, 'task')) {
    return { ok: false, code: 'BOOK_ORDER_LEDGER_PARTIAL', cutoff,
      results: [{ status: 'BOOK_ORDER_LEDGER_PARTIAL', taskCount: 0, itemCount: 0 }] };
  }
  if (await preDispatchReservedBatchSend(env, 'task')) {
    return { ok: false, code: 'BOOK_ORDER_SEND_RESERVED', cutoff,
      results: [{ status: 'BOOK_ORDER_SEND_RESERVED', taskCount: 0, itemCount: 0 }] };
  }
  const [taskResult, batchResult, directResult, snapshotResult, itemCancellationResult] = await Promise.all([
    env.DB.prepare(
      "SELECT t.id,t.owner,t.data FROM tasks t WHERE t.app='task' " +
      "AND COALESCE(json_extract(t.data,'$.deleted'),0)=0 " +
      "AND json_extract(t.data,'$.orderDelivery')='scheduled_batch_v1' " +
      "AND CAST(json_extract(t.data,'$.createdAt') AS INTEGER)<=? " +
      "AND NOT EXISTS (SELECT 1 FROM book_order_batch_items mapped " +
        "WHERE mapped.app=t.app AND mapped.task_id=t.id) " +
      "AND NOT EXISTS (SELECT 1 FROM book_order_sends direct " +
        "WHERE direct.app=t.app AND direct.task_id=t.id) " +
      "ORDER BY t.updated_at LIMIT 2000"
    ).bind(cutoff).all(),
    env.DB.prepare(
      "SELECT i.task_id FROM book_order_batch_items i JOIN book_order_sends s " +
      "ON s.app=i.app AND s.send_id=i.send_id WHERE i.app='task'"
    ).all(),
    env.DB.prepare(
      "SELECT task_id FROM book_order_sends WHERE app='task'"
    ).all(),
    env.DB.prepare("SELECT * FROM book_order_student_snapshots WHERE app='task' ORDER BY task_id,item_index,student_id").all(),
    env.DB.prepare("SELECT task_id,item_index FROM book_order_item_cancellations WHERE app='task' ORDER BY task_id,item_index").all()
  ]);
  const snapshotRows = snapshotResult.results || [];
  const identityRoster = snapshotRows.length ? (await loadOrderIdentityRoster(env, 'task') || false) : null;
  const done = new Set([...(batchResult.results || []), ...(directResult.results || [])].map(row => row.task_id));
  const groups = new Map();
  let identityFailures = 0;

  for (const row of taskResult.results || []) {
    if (done.has(row.id)) continue;
    let task;
    try { task = JSON.parse(row.data || '{}'); } catch (error) { continue; }
    if (task.deleted || task.orderDelivery !== 'scheduled_batch_v1' || Number(task.createdAt) > cutoff) continue;
    const cancelledIndexes = cancelledOrderItemIndexes(itemCancellationResult.results || [], row.id);
    const identity = await verifyOrderTaskSnapshotRows(
      row.id, row.owner, task, snapshotRows, identityRoster, cutoff, true, cancelledIndexes
    );
    if (identity.sealed && !identity.valid) { identityFailures++; continue; }
    const vendorName = String(task.orderVendor || '').trim();
    const items = (Array.isArray(task.orderItems) ? task.orderItems : [])
      .map((item, itemIndex) => cancelledIndexes.has(itemIndex) ? null : ({
        title: String((item && item.title) || '').trim(), qty: String((item && item.qty) || '').trim()
      }))
      .filter(Boolean)
      .filter(item => item.title);
    if (!vendorName || !items.length) continue;
    if (!groups.has(vendorName)) groups.set(vendorName, []);
    groups.get(vendorName).push({ taskId: row.id, items });
  }

  const results = identityFailures ? [{ vendorName: '', taskCount: identityFailures, itemCount: 0,
    status: 'ORDER_IDENTITY_MISMATCH' }] : [];
  for (const [vendorName, entries] of groups) {
    const chunks = taskBoundaryChunks(vendorName, entries);
    if (!chunks) {
      results.push({ vendorName, taskCount: entries.length, itemCount: entries.reduce((sum, entry) => sum + entry.items.length, 0), status: 'MESSAGE_TOO_LARGE' });
      continue;
    }
    for (const group of chunks) {
      if (!await renewBookOrderDispatchLock(env, 'task', lock, Date.now())) {
        results.push({ vendorName, taskCount: group.taskIds.length, itemCount: group.items.length,
          status: 'BOOK_ORDER_SEND_BUSY' });
        break;
      }
      const taskIds = group.taskIds.slice().sort();
      const batchKey = await sha256Hex([cutoff, vendorName, ...taskIds].join('\u001f'));
      const batchId = 'batch_' + batchKey.slice(0, 48);
      const response = await dispatchOrderMessage(
        env, 'task', batchId, vendorName, group.items, taskIds, '*', scheduledJson, 'scheduled'
      );
      const result = await response.json();
      results.push({ vendorName, taskCount: taskIds.length, itemCount: group.items.length,
        status: result && result.send && result.send.status || result.code || 'failed',
        errorCode: result.send?.errorCode || result.code });
    }
  }
  const busy = results.some(result => result.status === 'BOOK_ORDER_SEND_BUSY');
  return { ok: results.every(result => result.status === 'accepted'),
    ...(busy ? { code: 'BOOK_ORDER_SEND_BUSY' } : {}), cutoff, results };
}


export async function runRecordedBookOrderCron(env, scheduledAt) {
  let ownsRun = false;
  try {
    const inserted = await env.DB.prepare(
      'INSERT INTO book_order_cron_runs(scheduled_at) VALUES(?) ON CONFLICT(scheduled_at) DO NOTHING'
    ).bind(scheduledAt).run();
    ownsRun = Number(inserted.meta?.changes || 0) === 1;
    if (!ownsRun) return { ok: true, code: 'BOOK_ORDER_CRON_ALREADY_RECORDED', results: [] };
  } catch {
    console.error('BOOK_ORDER_CRON_RECORD_FAILED');
  }
  const finish = async result => {
    if (!ownsRun) return;
    try {
      await env.DB.prepare(
        'UPDATE book_order_cron_runs SET finished_at=?,result=? WHERE scheduled_at=? AND finished_at IS NULL'
      ).bind(Date.now(), JSON.stringify(result), scheduledAt).run();
    } catch {
      console.error('BOOK_ORDER_CRON_RECORD_FAILED');
    }
  };
  try {
    const result = await handleScheduledBookOrders(env, scheduledAt);
    await finish(result);
    return result;
  } catch (error) {
    await finish({ ok: false, code: 'BOOK_ORDER_CRON_FAILED', results: [] });
    throw error;
  }
}
