import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

import worker from './worker-core.js';
import {
  attemptParentFeedbackSend,
  feedbackMessageDeliveryState,
  handleScheduledParentFeedbackStatusRefresh,
  parentFeedbackV2CommentBudget
} from './parent-feedback-send.js';

const schema = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const migration016 = fs.readFileSync(new URL('./migrations/016_parent_feedback_send.sql', import.meta.url), 'utf8');
const migration017 = fs.readFileSync(new URL('./migrations/017_feedback_structured_fields.sql', import.meta.url), 'utf8');
const migration021 = fs.readFileSync(new URL('./migrations/021_parent_feedback_student_ids.sql', import.meta.url), 'utf8');
const migration051 = fs.readFileSync(new URL('./migrations/051_feedback_template_v2.sql', import.meta.url), 'utf8');
const migration067 = fs.readFileSync(new URL('./migrations/067_feedback_template_v3.sql', import.meta.url), 'utf8');

class D1Statement {
  constructor(database, sql) { this.database = database; this.sql = sql; this.args = []; }
  bind(...args) { this.args = args; return this; }
  first() { return this.database.prepare(this.sql).get(...this.args) || null; }
  all() { return { results: this.database.prepare(this.sql).all(...this.args) }; }
  run() {
    const result = this.database.prepare(this.sql).run(...this.args);
    return { meta: { changes: Number(result.changes || 0) } };
  }
}
class TestD1 {
  constructor() { this.database = new DatabaseSync(':memory:'); this.database.exec(schema); }
  prepare(sql) { return new D1Statement(this.database, sql); }
  batch(statements) { return statements.map(s => s.run()); }
}

const admin = { mode: 'admin', secret: 'director-secret' };
const person = (id, token) => ({ mode: 'person', id, token });

const fullEnvBase = {
  TASK_ADMIN_SECRET: 'director-secret',
  CONSULT_ADMIN_SECRET: 'consult-secret',
  WB_PARENT_FEEDBACK_SEND_ENABLED: 'true',
  SOLAPI_KAKAO_API_KEY: 'test-kakao-key',
  SOLAPI_KAKAO_API_SECRET: 'test-kakao-secret',
  SOLAPI_KAKAO_PF_ID: 'PF_TEST_0001',
  SOLAPI_KAKAO_TEMPLATE_ID: 'TPL_TEST_0001',
  SOLAPI_KAKAO_FEEDBACK_TEMPLATE_ID_V2: 'TPL_TEST_V2_0001',
  SOLAPI_KAKAO_FEEDBACK_TEMPLATE_ID_V3: 'TPL_TEST_V3_0001',
  SOLAPI_SENDER_NUMBER: '0212345678'
};

function acceptedResponse(index = 1) {
  return new Response(JSON.stringify({
    groupInfo: { groupId: 'GROUP_' + index },
    messageList: [{ messageId: 'MSG_' + index, statusCode: '2000' }]
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

async function withFetch(stub, action) {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  try { return await action(); } finally { globalThis.fetch = original; }
}

async function call(db, body, envPatch = {}, path = '/parent-feedback-send') {
  const response = await worker.fetch(new Request('https://worker.example' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app: 'task', ...body })
  }), { DB: db, ...fullEnvBase, ...envPatch });
  return { status: response.status, body: await response.json() };
}

const seededStaff = new WeakSet();
function ensureKimStaff(db) {
  if (seededStaff.has(db)) return;
  seededStaff.add(db);
  const now = Date.now();
  db.prepare("INSERT INTO staff (app,id,owner,data,updated_at,srv_at) VALUES ('task','S-kim','S-kim',?,?,?)")
    .bind(JSON.stringify({ id: 'S-kim', name: '김남기', deleted: false }), now, now).run();
  db.prepare("INSERT INTO tokens (app,token,staff_id,created_at,revoked) VALUES ('task','tok-kim','S-kim',?,0)").bind(now).run();
}

/** 항목별 변수가 채워진 피드백 요청 하나와, 그게 가리키는 지시서를 심는다.
 *  기본 status는 'content_approved_send_blocked' — 아직(자동발송이든 재시도든) 못 나간 상태를 흉내낸다. */
function seedFeedback(db, overrides = {}) {
  ensureKimStaff(db);
  const now = Date.now();
  const studentId = overrides.studentId === undefined ? 'student-test' : overrides.studentId;
  const templateVersion = overrides.templateVersion || 'v1';
  const task = {
    id: 'task-1', staffId: 'S-kim', title: '[정규] 테스트학생(중2) — 국어 독해',
    taskKind: 'lesson_instruction', studentId, studentName: '테스트학생', subject: '국어', deleted: false
  };
  db.prepare('INSERT INTO tasks (app,id,owner,data,updated_at,srv_at) VALUES (?,?,?,?,?,?)')
    .bind('task', task.id, task.staffId, JSON.stringify(task), now, now).run();

  const requestKey = overrides.requestKey || 'fbr_test0000000000000000000000000000000000000000';
  const fields = {
    teacherName: '김남기', studentName: '테스트학생', contentText: '독해 지문 3개 풀이',
    subjectText: '국어', homeworkText: '어휘 10개 복습',
    commentText: '근거를 찾아 설명하는 태도가 인상적이었습니다.',
    noticeText: '다음 수업에 교재를 준비해 주세요.',
    plusText: '오답을 스스로 설명함', minusText: '어휘',
    ...overrides.fields
  };
  if (studentId) {
    const roster = {
      roster: {
        updated: '2026-08-09', baseline: '2026-08',
        students: [{
          id: studentId, name: fields.studentName, grade: '중2', teacher: '김남기', subject: '국어',
          start: '2026-08', end: '', reason: '', teacherIds: ['S-kim'],
          ...overrides.rosterFields
        }]
      },
      bookStudents: []
    };
    db.prepare(
      "INSERT INTO private_rosters(app,data,updated_at) VALUES('task',?,?) " +
      'ON CONFLICT(app) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at'
    ).bind(JSON.stringify(roster), now).run();
  }
  db.prepare(
    'INSERT INTO feedback_requests (app,request_key,task_id,owner,feedback_date,feedback_type,template_version,' +
    'body,body_hash,teacher_name,student_id,student_name,content_text,subject_text,homework_text,comment_text,' +
    'notice_text,plus_text,minus_text,revision,status,created_at,updated_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)'
  ).bind('task', requestKey, task.id, 'S-kim', '2026-08-09', 'class_feedback', templateVersion,
    '오늘 테스트학생 수업 잘 마쳤습니다.', 'x'.repeat(64),
    fields.teacherName, studentId || null, fields.studentName, fields.contentText,
    fields.subjectText, fields.homeworkText, fields.commentText, fields.noticeText, fields.plusText, fields.minusText,
    overrides.status || 'content_approved_send_blocked', now, now).run();
  return { requestKey, taskId: task.id, studentId, studentName: fields.studentName };
}

function seedSiblingFeedbackVersion(db, sourceRequestKey, {
  requestKey = 'fbr_sibling00000000000000000000000000000000000000',
  templateVersion = 'v2', status = 'content_approved_send_blocked', noticeText = ''
} = {}) {
  const sourceRow = db.prepare('SELECT * FROM feedback_requests WHERE app=? AND request_key=?')
    .bind('task', sourceRequestKey).first();
  const now = Date.now();
  db.prepare(
    'INSERT INTO feedback_requests (app,request_key,task_id,owner,feedback_date,feedback_type,template_version,' +
    'body,body_hash,teacher_name,student_id,student_name,content_text,subject_text,homework_text,comment_text,' +
    'notice_text,plus_text,minus_text,revision,status,created_at,updated_at) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?)'
  ).bind(
    'task', requestKey, sourceRow.task_id, sourceRow.owner, sourceRow.feedback_date, sourceRow.feedback_type,
    templateVersion, sourceRow.body, sourceRow.body_hash, sourceRow.teacher_name, sourceRow.student_id,
    sourceRow.student_name, sourceRow.content_text, sourceRow.subject_text, sourceRow.homework_text,
    sourceRow.comment_text, noticeText, sourceRow.plus_text, sourceRow.minus_text, status, now, now
  ).run();
  return requestKey;
}

function registerGuardian(db, studentName, { studentId = 'student-test', phone = '01012345678', consent = 1 } = {}) {
  const now = Date.now();
  db.prepare(
    'INSERT INTO guardian_contacts_by_student ' +
    '(app,student_id,student_name,phone,consent,updated_at,updated_by) VALUES (?,?,?,?,?,?,?)'
  ).bind('task', studentId, studentName, phone, consent, now, 'director').run();
}

function seedFeedbackSend(db, requestKey, {
  sendId = 'pfs_status_test', status = 'dispatching', statusCode = null,
  groupId = null, messageId = null, safeErrorCode = null,
  messageHash = 'm'.repeat(64), createdAt = Date.now() - 60_000, updatedAt = createdAt
} = {}) {
  db.prepare(
    'INSERT INTO parent_feedback_sends ' +
    '(app,send_id,idempotency_key,feedback_request_key,student_id,student_name,message_hash,status,' +
    'provider_group_id,provider_message_id,provider_status_code,safe_error_code,' +
    'created_at,dispatch_started_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).bind(
    'task', sendId, ('idem_' + sendId).padEnd(64, 'x'), requestKey,
    'student-test', '테스트학생', messageHash, status,
    groupId, messageId, statusCode, safeErrorCode,
    createdAt, createdAt, updatedAt
  ).run();
  return sendId;
}

function v2FeedbackMessageHash(fields = {}) {
  const variables = {
    templateVersion: 'v2',
    studentName: '테스트학생',
    dateText: '2026년 8월 9일',
    subjectText: '국어',
    contentText: '독해 지문 3개 풀이',
    homeworkText: '어휘 10개 복습',
    commentText: '근거를 찾아 설명하는 태도가 인상적이었습니다.',
    ...fields
  };
  return createHash('sha256').update(JSON.stringify(variables)).digest('hex');
}

function v3FeedbackMessageHash(fields = {}) {
  const variables = {
    templateVersion: 'v3',
    studentName: '테스트학생',
    dateText: '2026년 8월 9일',
    subjectText: '국어',
    contentText: '독해 지문 3개 풀이',
    homeworkText: '어휘 10개 복습',
    commentText: '근거를 찾아 설명하는 태도가 인상적이었습니다.',
    noticeText: '다음 수업에 교재를 준비해 주세요.',
    ...fields
  };
  return createHash('sha256').update(JSON.stringify(variables)).digest('hex');
}

async function listFeedbackForDirector(db) {
  const response = await worker.fetch(new Request('https://worker.example/feedback-review', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app: 'task', auth: admin, action: 'list', limit: 100 })
  }), { DB: db, ...fullEnvBase });
  return { status: response.status, body: await response.json() };
}

async function listFeedbackForTeacher(db) {
  const response = await worker.fetch(new Request('https://worker.example/feedback-request', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      app: 'task', auth: person('S-kim', 'tok-kim'), action: 'list', limit: 100
    })
  }), { DB: db, ...fullEnvBase });
  return { status: response.status, body: await response.json() };
}

test('schema and migrations use stable student ids, and the send ledger itself stores no phone or message body', () => {
  for (const sql of [schema, migration016]) {
    const match = sql.match(/CREATE TABLE IF NOT EXISTS parent_feedback_sends\s*\([\s\S]*?\);/);
    assert.ok(match, 'parent_feedback_sends 테이블 정의를 찾을 수 없습니다');
    assert.doesNotMatch(match[0], /phone|message_body/i, '발송 이력 테이블에는 전화번호나 문자 본문을 남기지 않는다(해시만)');
  }
  assert.doesNotMatch(migration017, /DROP TABLE|DELETE FROM/i);
  assert.match(migration017, /ALTER TABLE feedback_requests ADD COLUMN teacher_name/);
  assert.doesNotMatch(migration021, /DROP TABLE|DELETE FROM/i);
  assert.match(migration021, /CREATE TABLE IF NOT EXISTS guardian_contacts_by_student/);
  assert.match(migration021, /ALTER TABLE feedback_requests ADD COLUMN student_id/);
  assert.match(migration021, /ALTER TABLE parent_feedback_sends ADD COLUMN student_id/);
  assert.doesNotMatch(migration051, /DROP TABLE|DELETE FROM|UPDATE feedback_requests/i);
  assert.match(migration051, /ALTER TABLE feedback_requests ADD COLUMN comment_text/);
  assert.doesNotMatch(migration067, /DROP TABLE|DELETE FROM|UPDATE feedback_requests/i);
  assert.match(migration067, /ALTER TABLE feedback_requests ADD COLUMN notice_text/);
  assert.match(schema, /notice_text\s+TEXT/);
});

test('V4/V5 send only approved variables and retain delivery hashes for teacher/admin views', async () => {
  for (const templateVersion of ['v4', 'v5']) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db, { templateVersion, fields: { homeworkText: '', noticeText: templateVersion === 'v5' ? '교재 준비' : '' } });
    registerGuardian(db, '테스트학생');
    let calls = 0;
    await withFetch(async (url, options) => {
      calls++;
      const message = JSON.parse(options.body).messages[0];
      assert.equal(message.kakaoOptions.templateId, 'APPROVED_' + templateVersion);
      assert.equal(message.kakaoOptions.disableSms, true);
      assert.equal(Object.hasOwn(message.kakaoOptions.variables, '#{과제}'), false);
      assert.equal(Object.hasOwn(message.kakaoOptions.variables, '#{안내사항}'), templateVersion === 'v5');
      assert.equal(Object.keys(message.kakaoOptions.variables).length, templateVersion === 'v5' ? 6 : 5);
      return acceptedResponse();
    }, async () => {
      const config = { ['SOLAPI_KAKAO_FEEDBACK_TEMPLATE_ID_' + templateVersion.toUpperCase()]: 'APPROVED_' + templateVersion };
      assert.equal((await call(db, { auth: admin, requestKey }, config)).status, 200);
      await call(db, { auth: admin, requestKey }, config);
      assert.equal(calls, 1, '동일 요청은 재발송하지 않는다');
    });
    for (const list of [listFeedbackForDirector, listFeedbackForTeacher]) {
      const result = await list(db);
      assert.equal(result.status, 200);
      assert.ok(JSON.stringify(result.body).includes(templateVersion));
      assert.ok(JSON.stringify(result.body).includes('queued'), JSON.stringify(result.body));
    }
  }
});

test('V4/V5 missing template IDs never fall back to old templates', async () => {
  for (const templateVersion of ['v4', 'v5']) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db, { templateVersion, fields: { homeworkText: '', noticeText: templateVersion === 'v5' ? '안내' : '' } });
    registerGuardian(db, '테스트학생');
    await withFetch(async () => { assert.fail('발송하면 안 된다'); }, async () => {
      assert.equal((await call(db, { auth: admin, requestKey })).body.code, 'SEND_DISABLED');
    });
  }
});

test('client cannot specify phone, recipient, message, or studentName — request rejected before any fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    for (const bad of [{ phone: '01000000000' }, { message: 'hi' }, { to: '010' }, { studentName: 'x' }]) {
      const r = await call(db, { auth: admin, requestKey, ...bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
  });
  assert.equal(fetches, 0);
});

test('send is disabled by default even with valid credentials unless the explicit switch is on', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const r = await call(db, { auth: admin, requestKey }, { WB_PARENT_FEEDBACK_SEND_ENABLED: 'false' });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'SEND_DISABLED');
  });
  assert.equal(fetches, 0);
});

test('global guardian pause overrides an enabled feedback delivery switch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const r = await call(db, { auth: admin, requestKey }, {
      ...fullEnvBase, WB_PARENT_FEEDBACK_SEND_ENABLED: 'true', WB_GUARDIAN_CONTACT_ENABLED: 'false'
    });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'SEND_DISABLED');
  });
  assert.equal(fetches, 0);
});

test('global guardian pause permits only an exact stable studentId allowlist match', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const r = await call(db, { auth: admin, requestKey }, {
      WB_GUARDIAN_CONTACT_ENABLED: 'false',
      WB_GUARDIAN_CONTACT_STUDENT_IDS: 'student-other,student-test'
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'sent');
  });
  assert.equal(fetches, 1);
});

test('feedback-only all-students gate falls back to the private roster mother phone before father', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { rosterFields: {
    phoneMother: '010-2222-3333', phoneFather: '010-4444-5555'
  } });
  let recipient = '';
  await withFetch(async (url, init) => {
    recipient = JSON.parse(init.body).messages[0].to;
    return acceptedResponse();
  }, async () => {
    const result = await call(db, { auth: admin, requestKey }, {
      WB_GUARDIAN_CONTACT_ENABLED: 'false',
      WB_GUARDIAN_CONTACT_STUDENT_IDS: '',
      WB_PARENT_FEEDBACK_ALL_STUDENTS_ENABLED: 'true'
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.status, 'sent');
  });
  assert.equal(recipient, '01022223333');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM guardian_contacts_by_student').first().count, 0,
    'roster fallback은 별도 보호자 연락처 행을 만들지 않는다');
});

test('roster fallback uses father only when no valid mother mobile exists and never uses student phone', async () => {
  for (const [rosterFields, expectedCode, expectedRecipient] of [
    [{ phoneMother: '', phoneFather: '010-4444-5555' }, '', '01044445555'],
    [{ phoneMother: '062-123-4567', phoneFather: '010-6666-7777' }, '', '01066667777'],
    [{ phoneSelf: '010-8888-9999', phoneMother: '', phoneFather: '' }, 'GUARDIAN_PHONE_MISSING', '']
  ]) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db, { rosterFields });
    let recipient = '';
    let fetches = 0;
    await withFetch(async (url, init) => {
      fetches += 1;
      recipient = JSON.parse(init.body).messages[0].to;
      return acceptedResponse();
    }, async () => {
      const result = await call(db, { auth: admin, requestKey }, {
        WB_GUARDIAN_CONTACT_ENABLED: 'false',
        WB_GUARDIAN_CONTACT_STUDENT_IDS: '',
        WB_PARENT_FEEDBACK_ALL_STUDENTS_ENABLED: 'true'
      });
      assert.equal(result.body.code || '', expectedCode);
    });
    assert.equal(recipient, expectedRecipient);
    assert.equal(fetches, expectedRecipient ? 1 : 0);
  }
});

test('an existing guardian row always overrides roster fallback and preserves its phone and consent rules', async () => {
  for (const [contact, expectedCode, expectedRecipient] of [
    [{ phone: '01011112222', consent: 0 }, 'GUARDIAN_CONSENT_MISSING', ''],
    [{ phone: '', consent: 1 }, 'GUARDIAN_PHONE_MISSING', ''],
    [{ phone: '01077778888', consent: 1 }, '', '01077778888']
  ]) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db, { rosterFields: {
      phoneMother: '01022223333', phoneFather: '01044445555'
    } });
    registerGuardian(db, '테스트학생', contact);
    let recipient = '';
    let fetches = 0;
    await withFetch(async (url, init) => {
      fetches += 1;
      recipient = JSON.parse(init.body).messages[0].to;
      return acceptedResponse();
    }, async () => {
      const result = await call(db, { auth: admin, requestKey }, {
        WB_GUARDIAN_CONTACT_ENABLED: 'false',
        WB_GUARDIAN_CONTACT_STUDENT_IDS: '',
        WB_PARENT_FEEDBACK_ALL_STUDENTS_ENABLED: 'true'
      });
      assert.equal(result.body.code || '', expectedCode);
    });
    assert.equal(recipient, expectedRecipient);
    assert.equal(fetches, expectedRecipient ? 1 : 0);
  }
});

test('only the director can trigger a manual retry, not the submitting teacher', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  const r = await call(db, { auth: person('S-kim', 'tok-kim'), requestKey });
  assert.equal(r.status, 403);
});

test('cancelled requests cannot be (re)sent', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { status: 'cancelled' });
  registerGuardian(db, '테스트학생');
  const r = await call(db, { auth: admin, requestKey });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'CANCELLED');
});

test('manager retries a balance rejection once without changing the message or erasing history', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => {
    fetches += 1;
    return new Response(JSON.stringify({ errorCode: 'NotEnoughBalance' }), { status: 402 });
  }, () => call(db, { auth: admin, requestKey }));
  const current = db.prepare('SELECT * FROM feedback_requests WHERE request_key=?').bind(requestKey).first();
  await withFetch(async () => { throw new Error('automatic submission must not retry a rejection'); },
    () => attemptParentFeedbackSend({ DB: db, ...fullEnvBase }, 'task', current));
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const results = await Promise.all([1, 2].map(() => call(db, {
      auth: { ...person('S-kim', 'tok-kim'), workSession: 'test-session' }, requestKey
    }, { TASK_MANAGER_STAFF_IDS_CONFIG: 'S-kim' })));
    assert.ok(results.some(result => result.body.status === 'sent'));
    const again = await call(db, { auth: admin, requestKey });
    assert.equal(again.body.code, 'ALREADY_SENT');
  });
  assert.equal(fetches, 2);
  const rows = db.prepare('SELECT status FROM parent_feedback_sends ORDER BY rowid').all().results;
  assert.deepEqual(rows.map(row => row.status), ['rejected', 'accepted']);
});

test('rows missing structured fields (legacy data) are blocked before any fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { fields: { contentText: '', plusText: '', minusText: '' } });
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const r = await call(db, { auth: admin, requestKey });
    assert.equal(r.body.code, 'FIELDS_INCOMPLETE');
  });
  assert.equal(fetches, 0);
});

test('no guardian contact registered at all is blocked before any fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const r = await call(db, { auth: admin, requestKey });
    assert.equal(r.body.code, 'GUARDIAN_NOT_REGISTERED');
  });
  assert.equal(fetches, 0);
});

test('phone registered but consent off is blocked before any fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생', { consent: 0 });
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const r = await call(db, { auth: admin, requestKey });
    assert.equal(r.body.code, 'GUARDIAN_CONSENT_MISSING');
  });
  assert.equal(fetches, 0);
});

test('legacy name-only guardian row is never used as a recipient', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  const now = Date.now();
  db.prepare(
    'INSERT INTO guardian_contacts(app,student_name,phone,consent,updated_at,updated_by) VALUES (?,?,?,?,?,?)'
  ).bind('task', '테스트학생', '01099998888', 1, now, 'legacy').run();
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const r = await call(db, { auth: admin, requestKey });
    assert.equal(r.body.code, 'GUARDIAN_NOT_REGISTERED');
  });
  assert.equal(fetches, 0, '이름만 같은 과거 연락처는 수신자로 추정하지 않는다');
});

test('studentId/name or current owner mismatch is blocked before guardian lookup and fetch', async () => {
  for (const mismatch of ['name', 'owner']) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db);
    registerGuardian(db, '테스트학생');
    if (mismatch === 'name') {
      const row = db.prepare("SELECT data FROM private_rosters WHERE app='task'").first();
      const document = JSON.parse(row.data);
      document.roster.students[0].name = '다른학생';
      db.prepare("UPDATE private_rosters SET data=? WHERE app='task'").bind(JSON.stringify(document)).run();
    } else {
      const row = db.prepare("SELECT data FROM tasks WHERE app='task' AND id='task-1'").first();
      const task = JSON.parse(row.data);
      task.staffId = 'S-other';
      db.prepare("UPDATE tasks SET data=? WHERE app='task' AND id='task-1'").bind(JSON.stringify(task)).run();
    }
    let fetches = 0;
    await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
      const r = await call(db, { auth: admin, requestKey });
      assert.equal(r.body.code, mismatch === 'name' ? 'STUDENT_IDENTITY_MISMATCH' : 'STUDENT_OWNER_MISMATCH');
    });
    assert.equal(fetches, 0, mismatch);
  }
});

test('guardian contact student-name snapshot must match the current verified roster identity', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  db.prepare(
    "UPDATE guardian_contacts_by_student SET student_name='동명이인학생' WHERE app='task' AND student_id='student-test'"
  ).run();
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const r = await call(db, { auth: admin, requestKey });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'GUARDIAN_IDENTITY_MISMATCH');
  });
  assert.equal(fetches, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM parent_feedback_sends').first().count, 0);
  const feedback = db.prepare(
    'SELECT review_note FROM feedback_requests WHERE app=? AND request_key=?'
  ).bind('task', requestKey).first();
  assert.match(feedback.review_note, /원생 명단.*보호자 연락처.*다시 저장/);
});

test('fields totalling over 900 characters are blocked before any fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { fields: { contentText: '가'.repeat(850) } });
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const r = await call(db, { auth: admin, requestKey });
    assert.equal(r.body.code, 'MESSAGE_TOO_LONG');
  });
  assert.equal(fetches, 0);
});

test('happy path: registered+consented guardian → sends a Kakao AlimTalk with the structured variables', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let sentPayload = null;
  let sentMessage = null;
  await withFetch(async (url, init) => {
    sentPayload = JSON.parse(init.body);
    sentMessage = sentPayload.messages[0];
    return acceptedResponse();
  }, async () => {
    const r = await call(db, { auth: admin, requestKey });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'sent');
  });
  assert.equal(sentMessage.to, '01012345678');
  assert.equal(sentMessage.type, 'ATA', '카카오 알림톡(ATA)으로 나가야 한다 — SMS/LMS가 아니다');
  assert.equal(sentMessage.kakaoOptions.pfId, 'PF_TEST_0001');
  assert.equal(sentMessage.kakaoOptions.templateId, 'TPL_TEST_0001');
  assert.equal(sentMessage.kakaoOptions.disableSms, true, '카카오로만 나가야 한다 — SMS로 조용히 대체 발송하지 않는다');
  assert.equal(sentMessage.kakaoOptions.variables['#{선생님}'], '김남기');
  assert.equal(sentMessage.kakaoOptions.variables['#{학생명}'], '테스트학생');
  assert.equal(sentMessage.kakaoOptions.variables['#{학습내용}'], '독해 지문 3개 풀이');
  assert.equal(sentMessage.kakaoOptions.variables['#{잘한점}'], '오답을 스스로 설명함');
  assert.equal(sentMessage.kakaoOptions.variables['#{보완점}'], '어휘');
  assert.deepEqual(Object.keys(sentMessage.kakaoOptions.variables).sort(),
    ['#{보완점}', '#{선생님}', '#{잘한점}', '#{학생명}', '#{학습내용}'].sort());
  assert.equal(sentPayload.strict, true);
  assert.equal(sentPayload.allowDuplicates, false);
  assert.equal(sentPayload.showMessageList, true);

  const row = db.prepare("SELECT status FROM feedback_requests WHERE request_key=?").bind(requestKey).first();
  assert.equal(row.status, 'sent', '발송 성공 후 feedback_requests 상태가 sent로 바뀐다');
});

test('v2 sends the requested six variables through its separate approved template id', async () => {
  const db = new TestD1();
  const requestedSubject = '국어 독해 · 비문학';
  const { requestKey } = seedFeedback(db, {
    templateVersion: 'v2', fields: { subjectText: requestedSubject }
  });
  registerGuardian(db, '테스트학생');
  let sentMessage = null;
  await withFetch(async (url, init) => {
    sentMessage = JSON.parse(init.body).messages[0];
    return acceptedResponse();
  }, async () => {
    const result = await call(db, { auth: admin, requestKey });
    assert.equal(result.status, 200);
    assert.equal(result.body.status, 'sent');
  });
  assert.equal(sentMessage.kakaoOptions.templateId, 'TPL_TEST_V2_0001');
  assert.deepEqual(sentMessage.kakaoOptions.variables, {
    '#{학생명}': '테스트학생', '#{일시}': '2026년 8월 9일', '#{과목}': requestedSubject,
    '#{수업내용진도}': '독해 지문 3개 풀이', '#{과제}': '어휘 10개 복습',
    '#{코멘트}': '근거를 찾아 설명하는 태도가 인상적이었습니다.'
  });
});

test('v3 sends seven variables including notice through its own approved template id', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v3' });
  registerGuardian(db, '테스트학생');
  let sentMessage = null;
  await withFetch(async (url, init) => {
    sentMessage = JSON.parse(init.body).messages[0];
    return acceptedResponse();
  }, async () => {
    const result = await call(db, { auth: admin, requestKey });
    assert.equal(result.status, 200);
    assert.equal(result.body.status, 'sent');
  });
  assert.equal(sentMessage.kakaoOptions.templateId, 'TPL_TEST_V3_0001');
  assert.deepEqual(sentMessage.kakaoOptions.variables, {
    '#{학생명}': '테스트학생', '#{일시}': '2026년 8월 9일', '#{과목}': '국어',
    '#{수업내용진도}': '독해 지문 3개 풀이', '#{과제}': '어휘 10개 복습',
    '#{코멘트}': '근거를 찾아 설명하는 태도가 인상적이었습니다.',
    '#{안내사항}': '다음 수업에 교재를 준비해 주세요.'
  });
});

test('v3 requires notice, its template secret, and the full seven-variable text to fit under 900 characters', async () => {
  for (const scenario of [
    { fields: { noticeText: '' }, env: {}, code: 'FIELDS_INCOMPLETE' },
    { fields: { noticeText: '\u00AD\u061C\u180E\u200B\u200F\u202A\u202E\u2060\u2066\u2069\uFEFF' },
      env: {}, code: 'FIELDS_INCOMPLETE' },
    { fields: {}, env: { SOLAPI_KAKAO_FEEDBACK_TEMPLATE_ID_V3: '' }, code: 'SEND_DISABLED' },
    { fields: { noticeText: '안'.repeat(800) }, env: {}, code: 'MESSAGE_TOO_LONG' }
  ]) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db, { templateVersion: 'v3', fields: scenario.fields });
    registerGuardian(db, '테스트학생');
    let fetches = 0;
    await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
      const result = await call(db, { auth: admin, requestKey }, scenario.env);
      assert.equal(result.body.code, scenario.code);
    });
    assert.equal(fetches, 0);
  }
});

test('v2 comment budget counts every approved-template blank line', () => {
  const fields = {
    studentName: '가'.repeat(40), dateText: '나'.repeat(20), subjectText: '다'.repeat(80),
    contentText: '라'.repeat(250), homeworkText: '마'.repeat(250), commentText: ''
  };
  const fixedText = '안녕하세요, WB 웩슬러브레인센터(독해력학원) 입니다.\n\n' +
    ' 학생의 오늘 수업 피드백을 정리해 보내드립니다.\n\n' +
    '- 일시 : \n\n- 과목 : \n\n- 수업내용 · 진도 : \n\n- 과제 : \n\n- 코멘트 : \n\n' +
    '문의 사항이 있으시면 학원으로 연락부탁드립니다. 감사합니다.';
  const used = fixedText.length + fields.studentName.length + fields.dateText.length +
    fields.subjectText.length + fields.contentText.length + fields.homeworkText.length;
  assert.equal(parentFeedbackV2CommentBudget(fields), Math.max(0, Math.min(600, 900 - used)));
});

test('v3 comment budget includes notice text and its two trailing blank lines', () => {
  const fields = {
    templateVersion: 'v3', studentName: '가'.repeat(20), dateText: '나'.repeat(12), subjectText: '다'.repeat(20),
    contentText: '라'.repeat(120), homeworkText: '마'.repeat(100), noticeText: '바'.repeat(80), commentText: ''
  };
  const fixedText = '안녕하세요, WB 웩슬러브레인센터(독해력학원) 입니다.\n\n' +
    ' 학생의 오늘 수업 피드백을 정리해 보내드립니다.\n\n' +
    '- 일시 : \n\n- 과목 : \n\n- 수업내용 · 진도 : \n\n- 과제 : \n\n- 코멘트 : \n\n' +
    '- 안내사항 : \n\n\n' +
    '문의 사항이 있으시면 학원으로 연락부탁드립니다. 감사합니다.';
  const used = fixedText.length + fields.studentName.length + fields.dateText.length + fields.subjectText.length +
    fields.contentText.length + fields.homeworkText.length + fields.noticeText.length;
  assert.equal(parentFeedbackV2CommentBudget(fields), Math.max(0, Math.min(600, 900 - used)));
});

test('resending the same content is idempotent — no second fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    await call(db, { auth: admin, requestKey });
  });
  assert.equal(fetches, 1);

  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const again = await call(db, { auth: admin, requestKey });
    assert.equal(again.status, 200);
    assert.equal(again.body.idempotent, true);
    assert.equal(again.body.code, 'ALREADY_SENT');
  });
  assert.equal(fetches, 1, '이미 보낸 건은 다시 발송하지 않는다');
});

test('a sent or possibly-sent sibling template blocks v2/v3 cross-version duplicates', async () => {
  const riskyCases = [
    { requestStatus: 'sent', sendStatus: null },
    { requestStatus: 'content_approved_send_blocked', sendStatus: 'reserved' },
    { requestStatus: 'content_approved_send_blocked', sendStatus: 'dispatching' },
    { requestStatus: 'content_approved_send_blocked', sendStatus: 'accepted' },
    { requestStatus: 'content_approved_send_blocked', sendStatus: 'unknown' }
  ];
  for (const [index, risk] of riskyCases.entries()) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db, { templateVersion: 'v3' });
    const siblingKey = seedSiblingFeedbackVersion(db, requestKey, {
      requestKey: 'fbr_risky_sibling_' + index, templateVersion: 'v2', status: risk.requestStatus
    });
    if (risk.sendStatus) {
      seedFeedbackSend(db, siblingKey, {
        sendId: 'pfs_cross_risk_' + index, status: risk.sendStatus,
        statusCode: risk.sendStatus === 'accepted' ? '2000' : null
      });
    }
    registerGuardian(db, '테스트학생');
    let fetches = 0;
    await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
      const result = await call(db, { auth: admin, requestKey });
      assert.equal(result.status, 409, risk.sendStatus || risk.requestStatus);
      assert.equal(result.body.code, 'CROSS_TEMPLATE_SEND_CONFLICT');
    });
    assert.equal(fetches, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM parent_feedback_sends WHERE feedback_request_key=?')
      .bind(requestKey).first().count, 0, '새 버전의 발송 예약도 만들지 않는다');
  }
});

test('cancelled, never-sent, and definitely rejected sibling templates do not block a safe version switch', async () => {
  const safeCases = [
    { requestStatus: 'cancelled', sendStatus: null },
    { requestStatus: 'content_approved_send_blocked', sendStatus: null },
    { requestStatus: 'content_approved_send_blocked', sendStatus: 'rejected' }
  ];
  for (const [index, safe] of safeCases.entries()) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db, { templateVersion: 'v3' });
    const siblingKey = seedSiblingFeedbackVersion(db, requestKey, {
      requestKey: 'fbr_safe_sibling_' + index, templateVersion: 'v2', status: safe.requestStatus
    });
    if (safe.sendStatus) {
      seedFeedbackSend(db, siblingKey, {
        sendId: 'pfs_cross_safe_' + index, status: safe.sendStatus, statusCode: '9999'
      });
    }
    registerGuardian(db, '테스트학생');
    let fetches = 0;
    await withFetch(async () => { fetches += 1; return acceptedResponse(index + 1); }, async () => {
      const result = await call(db, { auth: admin, requestKey });
      assert.equal(result.status, 200, safe.sendStatus || safe.requestStatus);
      assert.equal(result.body.status, 'sent');
    });
    assert.equal(fetches, 1);
  }
});

test('rejected provider response keeps feedback_requests blocked, not marked sent', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  await withFetch(async () => new Response(JSON.stringify({
    groupInfo: { groupId: 'G1' }, messageList: [{ messageId: 'M1', statusCode: '9999' }]
  }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
    const r = await call(db, { auth: admin, requestKey });
    assert.equal(r.body.status, 'content_approved_send_blocked');
  });
  const row = db.prepare("SELECT status, review_note FROM feedback_requests WHERE request_key=?").bind(requestKey).first();
  assert.equal(row.status, 'content_approved_send_blocked', '거절된 발송은 문구 상태를 sent로 바꾸지 않는다');
  assert.match(row.review_note, /거절/, '거절 사유가 review_note에 남는다');
});

test('HTTP 200 registration failure is rejected from failedMessageList and is never retried automatically', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => {
    fetches += 1;
    return new Response(JSON.stringify({
      groupInfo: { groupId: 'GROUP_FAILED' },
      failedMessageList: [{ messageId: 'MSG_FAILED', statusCode: '1011' }],
      messageList: []
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }, async () => {
    const first = await call(db, { auth: admin, requestKey });
    assert.equal(first.body.code, 'SOLAPI_STATUS_1011');
    assert.equal(first.body.status, 'content_approved_send_blocked');
    const current = db.prepare('SELECT * FROM feedback_requests WHERE request_key=?').bind(requestKey).first();
    const again = await attemptParentFeedbackSend({ DB: db, ...fullEnvBase }, 'task', current);
    assert.equal(again.idempotent, true);
    assert.equal(again.status, 'rejected');
  });
  assert.equal(fetches, 1);
  const ledger = db.prepare(
    'SELECT status, provider_status_code, safe_error_code FROM parent_feedback_sends WHERE feedback_request_key=?'
  ).bind(requestKey).first();
  assert.equal(ledger.status, 'rejected');
  assert.equal(ledger.provider_status_code, '1011');
  assert.equal(ledger.safe_error_code, 'SOLAPI_STATUS_1011');
});

test('unknown provider outcome is marked as verify-before-retry and a repeat call makes no fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => {
    fetches += 1;
    throw new Error('network down');
  }, async () => {
    const first = await call(db, { auth: admin, requestKey });
    assert.equal(first.body.code, 'SOLAPI_NETWORK');
    const again = await call(db, { auth: admin, requestKey });
    assert.equal(again.body.idempotent, true);
    assert.equal(again.body.status, 'unknown');
  });
  assert.equal(fetches, 1);
  const request = db.prepare('SELECT status,review_note FROM feedback_requests WHERE request_key=?').bind(requestKey).first();
  assert.equal(request.status, 'content_approved_send_blocked');
  assert.match(request.review_note, /^접수 여부 확인 필요/);
  assert.match(request.review_note, /재발송 금지/);
});

test('unknown prior attempt blocks a new idempotency key after guardian phone changes', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => {
    fetches += 1;
    throw new Error('network uncertainty');
  }, async () => {
    const first = await call(db, { auth: admin, requestKey });
    assert.equal(first.status, 202);
    assert.equal(first.body.code, 'SOLAPI_NETWORK');

    db.prepare(
      "UPDATE guardian_contacts_by_student SET phone='01087654321' WHERE app='task' AND student_id='student-test'"
    ).run();
    const changedPhone = await call(db, { auth: admin, requestKey });
    assert.equal(changedPhone.status, 202);
    assert.equal(changedPhone.body.code, 'PRIOR_SEND_UNCERTAIN');
    assert.equal(changedPhone.body.idempotent, true);
  });
  assert.equal(fetches, 1, '번호 변경으로 새 멱등키가 생겨도 이전 unknown 확인 전에는 호출하지 않는다');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM parent_feedback_sends').first().count, 1);
});

test('unknown prior attempt blocks a changed revision of the same feedback request', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  await withFetch(async () => {
    fetches += 1;
    throw new Error('network uncertainty');
  }, async () => {
    const first = await call(db, { auth: admin, requestKey });
    assert.equal(first.status, 202);
    db.prepare(
      "UPDATE feedback_requests SET revision=revision+1, content_text='수정된 학습 내용', " +
      "body_hash=? WHERE app='task' AND request_key=?"
    ).bind('y'.repeat(64), requestKey).run();
    const changedRevision = await call(db, { auth: admin, requestKey });
    assert.equal(changedRevision.status, 202);
    assert.equal(changedRevision.body.code, 'PRIOR_SEND_UNCERTAIN');
    assert.equal(changedRevision.body.idempotent, true);
  });
  assert.equal(fetches, 1, 'revision과 본문 해시가 달라도 이전 unknown 확인 전에는 호출하지 않는다');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM parent_feedback_sends').first().count, 1);
});

test('dispatching prior attempt blocks changed phone and revision without another fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  const now = Date.now();
  db.prepare(
    'INSERT INTO parent_feedback_sends ' +
    '(app,send_id,idempotency_key,feedback_request_key,student_id,student_name,message_hash,status,' +
    'created_at,dispatch_started_at,updated_at) VALUES (?,?,?,?,?,?,?,\'dispatching\',?,?,?)'
  ).bind(
    'task', 'pfs_inflight', 'z'.repeat(64), requestKey, 'student-test', '테스트학생',
    'a'.repeat(64), now, now, now
  ).run();
  db.prepare(
    "UPDATE guardian_contacts_by_student SET phone='01087654321' WHERE app='task' AND student_id='student-test'"
  ).run();
  db.prepare(
    "UPDATE feedback_requests SET revision=revision+1, content_text='수정된 학습 내용' " +
    "WHERE app='task' AND request_key=?"
  ).bind(requestKey).run();
  let fetches = 0;
  await withFetch(async () => { fetches += 1; return acceptedResponse(); }, async () => {
    const result = await call(db, { auth: admin, requestKey });
    assert.equal(result.status, 202);
    assert.equal(result.body.code, 'PRIOR_SEND_UNCERTAIN');
  });
  assert.equal(fetches, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM parent_feedback_sends').first().count, 1);
});

test('concurrent different phone, content hash, and revision atomically permit exactly one provider fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  const base = db.prepare(
    'SELECT * FROM feedback_requests WHERE app=? AND request_key=?'
  ).bind('task', requestKey).first();
  const revised = {
    ...base,
    revision: Number(base.revision) + 1,
    content_text: '동시에 수정된 학습 내용',
    body_hash: 'b'.repeat(64)
  };

  const originalPrepare = db.prepare.bind(db);
  let guardianReads = 0;
  let releaseGuardianReads;
  const bothGuardianReads = new Promise(resolve => { releaseGuardianReads = resolve; });
  db.prepare = sql => {
    const statement = originalPrepare(sql);
    if (String(sql).startsWith('SELECT student_name, phone, consent FROM guardian_contacts_by_student')) {
      const originalFirst = statement.first.bind(statement);
      statement.first = async () => {
        const index = guardianReads;
        guardianReads += 1;
        if (guardianReads === 2) releaseGuardianReads();
        await bothGuardianReads;
        const row = originalFirst();
        return { ...row, phone: index === 0 ? '01012345678' : '01087654321' };
      };
    }
    return statement;
  };

  let fetches = 0;
  let sentPhone = '';
  try {
    const results = await withFetch(async (url, options) => {
      fetches += 1;
      sentPhone = JSON.parse(options.body).messages[0].to;
      return acceptedResponse();
    }, () => Promise.all([
      attemptParentFeedbackSend({ DB: db, ...fullEnvBase }, 'task', base),
      attemptParentFeedbackSend({ DB: db, ...fullEnvBase }, 'task', revised)
    ]));
    assert.deepEqual(results.map(result => result.status).sort(), ['sent', 'unknown']);
    assert.equal(results.find(result => result.status === 'unknown').code, 'PRIOR_SEND_UNCERTAIN');
  } finally {
    db.prepare = originalPrepare;
  }
  assert.equal(guardianReads, 2, '두 요청 모두 서로 다른 수신번호를 계산한 뒤 원자 INSERT에서 경쟁한다');
  assert.equal(fetches, 1);
  assert.ok(['01012345678', '01087654321'].includes(sentPhone));
  assert.equal(originalPrepare(
    'SELECT COUNT(*) AS count FROM parent_feedback_sends WHERE feedback_request_key=?'
  ).bind(requestKey).first().count, 1);
});

test('ledger reservation and dispatch transition are one atomic insert before provider fetch', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  const originalPrepare = db.prepare.bind(db);
  let separateDispatchUpdates = 0;
  db.prepare = sql => {
    if (/UPDATE parent_feedback_sends SET status='dispatching'/i.test(String(sql))) {
      separateDispatchUpdates += 1;
    }
    return originalPrepare(sql);
  };
  await withFetch(async () => {
    const row = originalPrepare(
      'SELECT status,created_at,dispatch_started_at FROM parent_feedback_sends WHERE feedback_request_key=?'
    ).bind(requestKey).first();
    assert.equal(row.status, 'dispatching');
    assert.equal(Number(row.dispatch_started_at), Number(row.created_at));
    assert.ok(Number(row.dispatch_started_at) > 0);
    assert.equal(originalPrepare(
      "SELECT COUNT(*) AS count FROM parent_feedback_sends WHERE status='reserved'"
    ).first().count, 0);
    return acceptedResponse();
  }, async () => {
    const result = await call(db, { auth: admin, requestKey });
    assert.equal(result.status, 200);
  });
  assert.equal(separateDispatchUpdates, 0, 'reserved 행 생성 뒤 별도 dispatching 전환을 하지 않는다');
});

test('timeout covers a hanging Solapi response body and repeat remains idempotent', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db);
  registerGuardian(db, '테스트학생');
  let fetches = 0;
  const nativeSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) =>
    nativeSetTimeout(callback, delay === 8000 ? 5 : delay, ...args);
  try {
    await withFetch(async (url, options) => {
      fetches += 1;
      return {
        ok: true,
        status: 200,
        text() {
          return new Promise((resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
      };
    }, async () => {
      const first = await call(db, { auth: admin, requestKey });
      assert.equal(first.status, 202);
      assert.equal(first.body.code, 'SOLAPI_TIMEOUT');
      const again = await call(db, { auth: admin, requestKey });
      assert.equal(again.status, 202);
      assert.equal(again.body.idempotent, true);
      assert.equal(again.body.status, 'unknown');
    });
  } finally {
    globalThis.setTimeout = nativeSetTimeout;
  }
  assert.equal(fetches, 1);
});

test('provider HTTP errors retain only a safe code; 4xx is rejected and 5xx is unknown', async () => {
  for (const [httpStatus, expectedHttp, expectedLedger] of [[400, 502, 'rejected'], [503, 202, 'unknown']]) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db);
    registerGuardian(db, '테스트학생');
    const r = await withFetch(async () => new Response(JSON.stringify({
      errorCode: 'InvalidTemplate<script>',
      errorMessage: 'recipient 01099998888 secret abcdefghijklmnopqrstuvwxyz123456'
    }), { status: httpStatus }), () => call(db, { auth: admin, requestKey }));
    assert.equal(r.status, expectedHttp);
    assert.equal(r.body.code, 'SOLAPI_HTTP_' + httpStatus + '_INVALIDTEMPLATESCRIPT');
    assert.doesNotMatch(JSON.stringify(r.body), /01099998888|abcdefghijklmnopqrstuvwxyz123456/);
    const ledger = db.prepare(
      'SELECT status,safe_error_code FROM parent_feedback_sends WHERE feedback_request_key=?'
    ).bind(requestKey).first();
    assert.equal(ledger.status, expectedLedger);
  }
});

test('feedback delivery status is reduced to safe enums without exposing provider codes', () => {
  assert.equal(feedbackMessageDeliveryState({ status: 'accepted', provider_status_code: '2000' }), 'provider_queued');
  assert.equal(feedbackMessageDeliveryState({ status: 'accepted', provider_status_code: '3000' }), 'carrier_processing');
  assert.equal(feedbackMessageDeliveryState({ status: 'accepted', provider_status_code: '4000' }), 'delivered');
  assert.equal(feedbackMessageDeliveryState({ status: 'rejected', provider_status_code: '4010' }), 'failed');
  assert.equal(feedbackMessageDeliveryState({ status: 'dispatching' }), 'unknown');
  assert.equal(feedbackMessageDeliveryState({ status: 'unknown' }), 'unknown');
  for (const state of ['provider_queued', 'carrier_processing', 'delivered', 'failed', 'unknown']) {
    assert.doesNotMatch(state, /\d{4}|provider_message|provider_group/i);
  }
});

test('scheduled reconciliation hashes v3 noticeText and marks its delivered request sent', async () => {
  const db = new TestD1();
  const now = Date.now();
  const { requestKey } = seedFeedback(db, {
    templateVersion: 'v3', status: 'content_approved_send_blocked',
    fields: { commentText: '근\u200B거를 찾아 설명하는 태도가 인상적이었습니다.' }
  });
  seedFeedbackSend(db, requestKey, {
    sendId: 'pfs_v3_delivered', status: 'accepted', statusCode: '4000',
    groupId: 'GROUP_V3', messageId: 'MSG_V3', messageHash: v3FeedbackMessageHash(),
    createdAt: now - 2_000, updatedAt: now - 1_000
  });
  let fetches = 0;
  const result = await withFetch(async () => { fetches += 1; return acceptedResponse(); }, () =>
    handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now));
  assert.equal(result.ok, true);
  assert.equal(fetches, 0, '이미 4000으로 확정된 행은 솔라피를 다시 조회하지 않는다');
  const request = db.prepare('SELECT status,review_note FROM feedback_requests WHERE request_key=?')
    .bind(requestKey).first();
  assert.equal(request.status, 'sent');
  assert.equal(request.review_note, null);
  const listed = await listFeedbackForDirector(db);
  assert.equal(listed.status, 200);
  const feedback = listed.body.requests.find(item => item.requestKey === requestKey);
  assert.equal(feedback.commentText, '근거를 찾아 설명하는 태도가 인상적이었습니다.');
  assert.equal(feedback.messageDeliveryState, 'delivered',
    '조회 hash도 발송/reconcile과 같은 format-control 정규화를 사용해야 한다');
});

test('scheduled status refresh serializes multiple messageIds as repeated query params', async () => {
  const db = new TestD1();
  const now = Date.now();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v2', status: 'sent' });
  const messageHash = v2FeedbackMessageHash();
  seedFeedbackSend(db, requestKey, {
    sendId: 'pfs_query_a', status: 'accepted', statusCode: '2000',
    groupId: 'GROUP_QUERY_A', messageId: 'MSG_QUERY_A', messageHash,
    createdAt: now - 2_000, updatedAt: now - 2_000
  });
  seedFeedbackSend(db, requestKey, {
    sendId: 'pfs_query_b', status: 'accepted', statusCode: '2000',
    groupId: 'GROUP_QUERY_B', messageId: 'MSG_QUERY_B', messageHash,
    createdAt: now - 1_000, updatedAt: now - 1_000
  });

  let listFetches = 0;
  const refreshed = await withFetch(async (url, init = {}) => {
    const parsed = new URL(String(url));
    listFetches += 1;
    assert.equal(parsed.pathname, '/messages/v4/list');
    assert.equal(String(init.method || 'GET').toUpperCase(), 'GET');
    assert.deepEqual(parsed.searchParams.getAll('messageIds'), ['MSG_QUERY_A', 'MSG_QUERY_B']);
    assert.equal(parsed.searchParams.get('messageIds')?.startsWith('['), false,
      '복수 ID를 JSON 배열 문자열 한 값으로 보내면 안 된다');
    return new Response(JSON.stringify({
      messageList: {
        MSG_QUERY_A: { messageId: 'MSG_QUERY_A', groupId: 'GROUP_QUERY_A', statusCode: '4000' },
        MSG_QUERY_B: { messageId: 'MSG_QUERY_B', groupId: 'GROUP_QUERY_B', statusCode: '4000' }
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }, () => handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now));

  assert.equal(listFetches, 1);
  assert.equal(refreshed.updated, 2, JSON.stringify(refreshed));
  assert.equal(db.prepare(
    "SELECT COUNT(*) AS count FROM parent_feedback_sends WHERE provider_status_code='4000'"
  ).first().count, 2);
});

test('corrected lookup heals a legacy SOLAPI_STATUS_NOT_FOUND row to delivered without resending', async () => {
  const db = new TestD1();
  const now = Date.now();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v2' });
  const sendId = seedFeedbackSend(db, requestKey, {
    sendId: 'pfs_legacy_not_found', status: 'unknown', statusCode: '2000',
    groupId: 'GROUP_LEGACY', messageId: 'MSG_LEGACY',
    safeErrorCode: 'SOLAPI_STATUS_NOT_FOUND', messageHash: v2FeedbackMessageHash(),
    createdAt: now - 2 * 24 * 60 * 60_000, updatedAt: now - 60_000
  });

  let listFetches = 0;
  const refreshed = await withFetch(async (url, init = {}) => {
    const parsed = new URL(String(url));
    listFetches += 1;
    assert.equal(parsed.pathname, '/messages/v4/list');
    assert.equal(String(init.method || 'GET').toUpperCase(), 'GET', '상태 복구 중 재발송 POST를 하면 안 된다');
    assert.deepEqual(parsed.searchParams.getAll('messageIds'), ['MSG_LEGACY']);
    return new Response(JSON.stringify({
      messageList: {
        MSG_LEGACY: { messageId: 'MSG_LEGACY', groupId: 'GROUP_LEGACY', statusCode: '4000' }
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }, () => handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now));

  assert.equal(listFetches, 1);
  assert.equal(refreshed.updated, 1, JSON.stringify(refreshed));
  assert.deepEqual({ ...db.prepare(
    'SELECT status,provider_status_code,safe_error_code FROM parent_feedback_sends WHERE send_id=?'
  ).bind(sendId).first() }, {
    status: 'accepted', provider_status_code: '4000', safe_error_code: null
  });
  assert.deepEqual({ ...db.prepare(
    'SELECT status,review_note FROM feedback_requests WHERE request_key=?'
  ).bind(requestKey).first() }, { status: 'sent', review_note: null });
});

test('legacy SOLAPI_STATUS_NOT_FOUND becomes terminal after one corrected lookup still finds no message', async () => {
  const db = new TestD1();
  const now = Date.now();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v2' });
  const sendId = seedFeedbackSend(db, requestKey, {
    sendId: 'pfs_legacy_still_missing', status: 'unknown', statusCode: '2000',
    groupId: 'GROUP_MISSING', messageId: 'MSG_MISSING',
    safeErrorCode: 'SOLAPI_STATUS_NOT_FOUND', messageHash: v2FeedbackMessageHash(),
    createdAt: now - 2 * 24 * 60 * 60_000, updatedAt: now - 60_000
  });

  let listFetches = 0;
  const first = await withFetch(async (url, init = {}) => {
    listFetches += 1;
    assert.equal(new URL(String(url)).pathname, '/messages/v4/list');
    assert.equal(String(init.method || 'GET').toUpperCase(), 'GET');
    return new Response(JSON.stringify({ messageList: {} }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  }, () => handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now));

  assert.equal(first.updated, 1, JSON.stringify(first));
  assert.deepEqual({ ...db.prepare(
    'SELECT status,provider_status_code,safe_error_code FROM parent_feedback_sends WHERE send_id=?'
  ).bind(sendId).first() }, {
    status: 'unknown', provider_status_code: '2000',
    safe_error_code: 'SOLAPI_STATUS_CONFIRMED_NOT_FOUND'
  });

  const second = await withFetch(async () => {
    listFetches += 1;
    throw new Error('확정 누락은 이후 cron에서 반복 조회하면 안 된다');
  }, () => handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now + 10 * 60_000));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.checked, 0);
  assert.equal(listFetches, 1, '수정된 형식으로 딱 한 번만 재조회해야 한다');
});

test('scheduled status refresh recovers a delivered orphan by exact customFields wbSendId and blocks every repeat send', async () => {
  const db = new TestD1();
  const now = Date.now();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v2' });
  registerGuardian(db, '테스트학생');
  await withFetch(async () => acceptedResponse(77), async () => {
    const initiallyAccepted = await call(db, { auth: admin, requestKey });
    assert.equal(initiallyAccepted.status, 200);
  });
  const acceptedLedger = db.prepare(
    'SELECT send_id FROM parent_feedback_sends WHERE feedback_request_key=?'
  ).bind(requestKey).first();
  const sendId = acceptedLedger.send_id;
  db.prepare(
    "UPDATE parent_feedback_sends SET status='dispatching',provider_group_id=NULL," +
    'provider_message_id=NULL,provider_status_code=NULL,safe_error_code=NULL,' +
    'created_at=?,dispatch_started_at=?,updated_at=? WHERE send_id=?'
  ).bind(now - 60_000, now - 60_000, now - 60_000, sendId).run();
  db.prepare(
    "UPDATE feedback_requests SET status='content_approved_send_blocked'," +
    "review_note='접수 여부 확인 필요 — 확인 전 재발송 금지' WHERE request_key=?"
  ).bind(requestKey).run();

  let listFetches = 0;
  let sendFetches = 0;
  await withFetch(async (url, init = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/messages/v4/list') {
      listFetches += 1;
      assert.equal(String(init.method || 'GET').toUpperCase(), 'GET');
      assert.ok(parsed.searchParams.get('startDate'), 'orphan lookup must use a bounded start date');
      assert.ok(parsed.searchParams.get('endDate'), 'orphan lookup must use a bounded end date');
      assert.equal(parsed.searchParams.get('dateType'), 'CREATED');
      assert.equal(parsed.searchParams.get('type'), 'ATA');
      return new Response(JSON.stringify({
        messageList: {
          MSG_RECOVERED: {
            messageId: 'MSG_RECOVERED', groupId: 'GROUP_RECOVERED', type: 'ATA', statusCode: '4000',
            dateCreated: new Date(now - 59_000).toISOString(),
            customFields: { wbSendId: sendId },
            kakaoOptions: { templateId: 'TPL_TEST_V2_0001' }
          }
        },
        limit: 20, startKey: null
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    sendFetches += 1;
    throw new Error('recovered feedback must never be sent again');
  }, async () => {
    const refreshed = await handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now);
    assert.equal(refreshed.ok, true, JSON.stringify(refreshed));

    const ledger = db.prepare(
      'SELECT status,provider_group_id,provider_message_id,provider_status_code,safe_error_code ' +
      'FROM parent_feedback_sends WHERE send_id=?'
    ).bind(sendId).first();
    assert.deepEqual({ ...ledger }, {
      status: 'accepted', provider_group_id: 'GROUP_RECOVERED', provider_message_id: 'MSG_RECOVERED',
      provider_status_code: '4000', safe_error_code: null
    });
    const request = db.prepare(
      'SELECT status,review_note FROM feedback_requests WHERE request_key=?'
    ).bind(requestKey).first();
    assert.deepEqual({ ...request }, { status: 'sent', review_note: null });

    const repeated = await call(db, { auth: admin, requestKey });
    assert.equal(repeated.status, 200);
    assert.equal(repeated.body.code, 'ALREADY_SENT');
    assert.equal(repeated.body.idempotent, true);
  });

  assert.equal(listFetches, 1);
  assert.equal(sendFetches, 0, '상태 복구 뒤 반복 클릭은 공급자 발송 API를 다시 호출하면 안 된다');
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM parent_feedback_sends WHERE feedback_request_key=?'
  ).bind(requestKey).first().count, 1, '복구는 기존 원장 한 건을 갱신하고 재발송 원장을 만들지 않는다');
});

test('a teacher can look up the result of their uncertain feedback without sending it again', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v2' });
  const sendId = seedFeedbackSend(db, requestKey, {
    status:'unknown', safeErrorCode:'SOLAPI_STATUS_RECOVERY_NOT_FOUND', messageHash:v2FeedbackMessageHash()
  });
  let lookups = 0;
  await withFetch(async (url, init) => {
    assert.equal(new URL(url).pathname, '/messages/v4/list');
    assert.equal(init?.method || 'GET', 'GET');
    lookups++;
    return Response.json({messageList:{RECOVERED:{
      messageId:'RECOVERED', groupId:'RECOVERED_GROUP', type:'ATA', statusCode:'4000', customFields:{wbSendId:sendId}
    }}});
  }, async () => {
    const result = await call(db, { auth:person('S-kim','tok-kim'), action:'check_delivery', requestKey }, {}, '/feedback-request');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.request.messageDeliveryState, 'delivered');
    assert.equal(result.body.request.status, 'sent');
  });
  assert.equal(lookups,1);
  assert.equal(db.prepare('SELECT count(*) n FROM parent_feedback_sends').first().n,1);
});

test('manual result lookup denies another teacher and leaves an unmatched attempt uncertain', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { templateVersion:'v2' });
  const sendId = seedFeedbackSend(db, requestKey, {
    status:'unknown', safeErrorCode:'SOLAPI_STATUS_RECOVERY_NOT_FOUND', messageHash:v2FeedbackMessageHash()
  });
  const now = Date.now();
  db.prepare("INSERT INTO staff(app,id,owner,data,updated_at,srv_at) VALUES ('task','S-other','S-other',?,?,?)")
    .bind(JSON.stringify({id:'S-other',name:'다른 합성 선생님',deleted:false}),now,now).run();
  db.prepare("INSERT INTO tokens(app,token,staff_id,created_at,revoked) VALUES ('task','tok-other','S-other',?,0)").bind(now).run();
  let lookups = 0;
  await withFetch(async (url,init) => {
    assert.equal(new URL(url).pathname,'/messages/v4/list');
    assert.equal(init?.method || 'GET','GET');
    lookups++;
    return Response.json({messageList:{}});
  }, async () => {
    const other = await call(db,{auth:person('S-other','tok-other'),action:'check_delivery',requestKey},{},'/feedback-request');
    assert.equal(other.status,404);
    assert.equal(lookups,0);
    const first = await call(db,{auth:admin,action:'check_delivery',requestKey},{},'/feedback-review');
    assert.equal(first.status,200);
    assert.equal(first.body.request.messageDeliveryState,'unknown');
    const repeat = await call(db,{auth:admin,action:'check_delivery',requestKey},{},'/feedback-review');
    assert.equal(repeat.status,200);
    assert.equal(lookups,1);
  });
  assert.equal(db.prepare('SELECT status FROM parent_feedback_sends WHERE send_id=?').bind(sendId).first().status,'unknown');
});

test('orphan recovery fails closed when customFields wbSendId differs and a repeat click still cannot resend', async () => {
  const db = new TestD1();
  const now = Date.now();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v2' });
  registerGuardian(db, '테스트학생');
  const sendId = seedFeedbackSend(db, requestKey, {
    sendId: 'pfs_orphan_mismatch', createdAt: now - 60_000, updatedAt: now - 60_000
  });
  let sendFetches = 0;

  await withFetch(async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/messages/v4/list') {
      return new Response(JSON.stringify({
        messageList: {
          MSG_OTHER: {
            messageId: 'MSG_OTHER', groupId: 'GROUP_OTHER', type: 'ATA', statusCode: '4000',
            dateCreated: new Date(now - 59_000).toISOString(),
            customFields: { wbSendId: 'pfs_someone_else' },
            kakaoOptions: { templateId: 'TPL_TEST_V2_0001' }
          }
        }, limit: 20, startKey: null
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    sendFetches += 1;
    return acceptedResponse();
  }, async () => {
    await handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now);
    const ledger = db.prepare(
      'SELECT status,provider_message_id,provider_status_code FROM parent_feedback_sends WHERE send_id=?'
    ).bind(sendId).first();
    assert.deepEqual({ ...ledger }, { status: 'dispatching', provider_message_id: null, provider_status_code: null });

    const repeated = await call(db, { auth: admin, requestKey });
    assert.equal(repeated.status, 202);
    assert.equal(repeated.body.code, 'PRIOR_SEND_UNCERTAIN');
  });

  assert.equal(sendFetches, 0);
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM parent_feedback_sends WHERE feedback_request_key=?'
  ).bind(requestKey).first().count, 1);
});

test('director and teacher feedback lists expose only a safe delivery state and never raw Solapi values', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v2', status: 'sent' });
  seedFeedbackSend(db, requestKey, {
    sendId: 'pfs_private_provider_values', status: 'accepted', statusCode: '4000',
    groupId: 'GROUP_MUST_NOT_LEAK', messageId: 'MSG_MUST_NOT_LEAK',
    messageHash: v2FeedbackMessageHash()
  });

  for (const listed of [await listFeedbackForDirector(db), await listFeedbackForTeacher(db)]) {
    assert.equal(listed.status, 200);
    assert.equal(listed.body.requests.length, 1);
    assert.equal(listed.body.requests[0].messageDeliveryState, 'delivered');
    const serialized = JSON.stringify(listed.body);
    assert.doesNotMatch(serialized, /GROUP_MUST_NOT_LEAK|MSG_MUST_NOT_LEAK|\b4000\b/);
    assert.doesNotMatch(serialized, /provider(?:Group|Message|Status|_group|_message|_status)/i);
  }
});

test('a delivered attempt outranks later rejected or unknown attempts in both feedback list APIs', async () => {
  for (const later of [
    { status: 'rejected', statusCode: '4010', safeErrorCode: 'SOLAPI_STATUS_4010' },
    { status: 'unknown', statusCode: null, safeErrorCode: 'SOLAPI_STATUS_NOT_FOUND' }
  ]) {
    const db = new TestD1();
    const now = Date.now();
    const { requestKey } = seedFeedback(db, { templateVersion: 'v2', status: 'sent' });
    const messageHash = v2FeedbackMessageHash();
    seedFeedbackSend(db, requestKey, {
      sendId: 'pfs_delivered_first', status: 'accepted', statusCode: '4000',
      groupId: 'GROUP_DELIVERED', messageId: 'MSG_DELIVERED', messageHash,
      createdAt: now - 2_000, updatedAt: now - 2_000
    });
    seedFeedbackSend(db, requestKey, {
      sendId: 'pfs_later_' + later.status, ...later,
      groupId: 'GROUP_LATER', messageId: 'MSG_LATER', messageHash,
      createdAt: now - 1_000, updatedAt: now - 1_000
    });

    for (const listed of [await listFeedbackForDirector(db), await listFeedbackForTeacher(db)]) {
      assert.equal(listed.status, 200);
      assert.equal(listed.body.requests[0].messageDeliveryState, 'delivered',
        `더 최신 ${later.status} 행이 과거의 실제 수신완료를 덮으면 안 된다`);
    }
  }
});

test('a terminal ledger update self-heals its feedback request on the next cron after one CAS miss', async () => {
  for (const scenario of [
    { providerCode: '4000', ledgerStatus: 'accepted', beforeStatus: 'content_approved_send_blocked', afterStatus: 'sent', afterNote: null },
    {
      providerCode: '4010', ledgerStatus: 'rejected', beforeStatus: 'sent',
      afterStatus: 'content_approved_send_blocked', afterNote: '카카오 발송 결과가 실패로 확인되었습니다'
    }
  ]) {
    const db = new TestD1();
    const { requestKey } = seedFeedback(db, { templateVersion: 'v2' });
    registerGuardian(db, '테스트학생');
    await withFetch(async () => acceptedResponse(91), async () => {
      const sent = await call(db, { auth: admin, requestKey });
      assert.equal(sent.status, 200);
    });
    const ledger = db.prepare(
      'SELECT send_id,provider_group_id,provider_message_id,created_at FROM parent_feedback_sends WHERE feedback_request_key=?'
    ).bind(requestKey).first();
    const now = Math.max(Date.now(), Number(ledger.created_at)) + 60_000;
    db.prepare(
      'UPDATE feedback_requests SET status=?,review_note=?,updated_at=? WHERE request_key=?'
    ).bind(scenario.beforeStatus, scenario.beforeStatus === 'sent' ? null : '이전 상태', now - 10_000, requestKey).run();

    const originalPrepare = db.prepare.bind(db);
    let failOneRequestUpdate = true;
    db.prepare = sql => {
      const statement = originalPrepare(sql);
      if (failOneRequestUpdate && /^UPDATE feedback_requests SET status=\?,review_note=\?,updated_at=\?/.test(String(sql))) {
        statement.run = () => {
          failOneRequestUpdate = false;
          return { meta: { changes: 0 } };
        };
      }
      return statement;
    };

    try {
      const first = await withFetch(async (url) => {
        assert.equal(new URL(String(url)).pathname, '/messages/v4/list');
        return new Response(JSON.stringify({
          messageList: {
            [ledger.provider_message_id]: {
              messageId: ledger.provider_message_id,
              groupId: ledger.provider_group_id,
              statusCode: scenario.providerCode
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }, () => handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now));
      assert.equal(first.updated, 1);
      assert.equal(first.requestUpdated, 0, '첫 cron의 feedback_requests CAS 실패를 재발송으로 보완하면 안 된다');
      assert.equal(originalPrepare(
        'SELECT status FROM parent_feedback_sends WHERE send_id=?'
      ).bind(ledger.send_id).first().status, scenario.ledgerStatus);
      assert.equal(originalPrepare(
        'SELECT status FROM feedback_requests WHERE request_key=?'
      ).bind(requestKey).first().status, scenario.beforeStatus);

      const second = await withFetch(async () => {
        throw new Error('terminal ledger self-heal must not query or resend through Solapi');
      }, () => handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now + 10 * 60_000));
      assert.equal(second.ok, true, JSON.stringify(second));
      assert.equal(second.requestUpdated, 1);
      const healed = originalPrepare(
        'SELECT status,review_note FROM feedback_requests WHERE request_key=?'
      ).bind(requestKey).first();
      assert.deepEqual({ ...healed }, { status: scenario.afterStatus, review_note: scenario.afterNote });
    } finally {
      db.prepare = originalPrepare;
    }
  }
});

test('orphan recovery follows nextKey pages with a bounded template query until the exact wbSendId is found', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v2' });
  registerGuardian(db, '테스트학생');
  await withFetch(async () => acceptedResponse(92), async () => {
    const sent = await call(db, { auth: admin, requestKey });
    assert.equal(sent.status, 200);
  });
  const accepted = db.prepare(
    'SELECT send_id,created_at FROM parent_feedback_sends WHERE feedback_request_key=?'
  ).bind(requestKey).first();
  const now = Math.max(Date.now(), Number(accepted.created_at)) + 120_000;
  db.prepare(
    "UPDATE parent_feedback_sends SET status='dispatching',provider_group_id=NULL,provider_message_id=NULL," +
    'provider_status_code=NULL,safe_error_code=NULL,created_at=?,dispatch_started_at=?,updated_at=? WHERE send_id=?'
  ).bind(now - 60_000, now - 60_000, now - 60_000, accepted.send_id).run();
  db.prepare(
    "UPDATE feedback_requests SET status='content_approved_send_blocked',review_note='이전 상태',updated_at=? " +
    'WHERE request_key=?'
  ).bind(now - 30_000, requestKey).run();

  const pageQueries = [];
  const result = await withFetch(async (url, init = {}) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.pathname, '/messages/v4/list');
    assert.equal(String(init.method || 'GET').toUpperCase(), 'GET');
    const query = Object.fromEntries(parsed.searchParams.entries());
    pageQueries.push(query);
    for (const [key, value] of Object.entries({
      limit: '20', dateType: 'CREATED', type: 'ATA',
      criteria: 'kakaoTemplateId', cond: 'eq', value: 'TPL_TEST_V2_0001'
    })) assert.equal(query[key], value, `모든 복구 페이지가 ${key} 조건을 유지해야 한다`);
    assert.ok(query.startDate);
    assert.ok(query.endDate);

    if (pageQueries.length === 1) {
      assert.equal(query.startKey, undefined);
      return new Response(JSON.stringify({
        messageList: {
          MSG_OTHER: {
            messageId: 'MSG_OTHER', groupId: 'GROUP_OTHER', statusCode: '4000',
            customFields: { wbSendId: 'pfs_not_the_target' }
          }
        },
        nextKey: 'PAGE_TWO'
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.equal(pageQueries.length, 2, '일치 항목을 찾은 뒤 불필요한 추가 페이지를 요청하면 안 된다');
    assert.equal(query.startKey, 'PAGE_TWO');
    return new Response(JSON.stringify({
      messageList: {
        MSG_EXACT: {
          messageId: 'MSG_EXACT', groupId: 'GROUP_EXACT', statusCode: '4000',
          customFields: { wbSendId: accepted.send_id }
        }
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }, () => handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now));

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(pageQueries.length, 2);
  assert.deepEqual({ ...db.prepare(
    'SELECT status,provider_message_id,provider_status_code FROM parent_feedback_sends WHERE send_id=?'
  ).bind(accepted.send_id).first() }, {
    status: 'accepted', provider_message_id: 'MSG_EXACT', provider_status_code: '4000'
  });
  assert.equal(db.prepare(
    'SELECT status FROM feedback_requests WHERE request_key=?'
  ).bind(requestKey).first().status, 'sent');
});

test('v3 orphan recovery narrows the Solapi lookup with the v3 approved template id', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v3' });
  const now = Date.now();
  seedFeedbackSend(db, requestKey, {
    sendId: 'pfs_v3_orphan', status: 'dispatching', messageHash: v3FeedbackMessageHash(),
    createdAt: now - 30_000, updatedAt: now - 30_000
  });
  const result = await withFetch(async (url) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.searchParams.get('criteria'), 'kakaoTemplateId');
    assert.equal(parsed.searchParams.get('value'), 'TPL_TEST_V3_0001');
    return new Response(JSON.stringify({
      messageList: {
        MSG_V3_EXACT: {
          messageId: 'MSG_V3_EXACT', groupId: 'GROUP_V3_EXACT', statusCode: '4000',
          customFields: { wbSendId: 'pfs_v3_orphan' }
        }
      }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }, () => handleScheduledParentFeedbackStatusRefresh({ DB: db, ...fullEnvBase }, now));
  assert.equal(result.ok, true);
  assert.equal(db.prepare('SELECT status FROM feedback_requests WHERE request_key=?')
    .bind(requestKey).first().status, 'sent');
});

test('an accepted ledger row with no provider code blocks a new provider POST', async () => {
  const db = new TestD1();
  const { requestKey } = seedFeedback(db, { templateVersion: 'v2' });
  registerGuardian(db, '테스트학생');
  seedFeedbackSend(db, requestKey, {
    sendId: 'pfs_accepted_without_code', status: 'accepted', statusCode: null,
    groupId: 'GROUP_WITHOUT_CODE', messageId: 'MSG_WITHOUT_CODE',
    messageHash: v2FeedbackMessageHash()
  });
  let fetches = 0;
  const repeated = await withFetch(async () => {
    fetches += 1;
    return acceptedResponse(93);
  }, () => call(db, { auth: admin, requestKey }));
  assert.equal(repeated.status, 202);
  assert.equal(repeated.body.code, 'PRIOR_SEND_UNCERTAIN');
  assert.equal(fetches, 0, '공급자 코드가 비어 있어도 accepted 원장이 있으면 새 POST를 보내면 안 된다');
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM parent_feedback_sends WHERE feedback_request_key=?'
  ).bind(requestKey).first().count, 1);
});

test('consult app cannot use this feature', async () => {
  const db = new TestD1();
  const response = await worker.fetch(new Request('https://worker.example/parent-feedback-send', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app: 'consult', auth: { mode: 'admin', secret: 'consult-secret' }, requestKey: 'fbr_x' })
  }), { DB: db, ...fullEnvBase });
  assert.equal(response.status, 400);
});
