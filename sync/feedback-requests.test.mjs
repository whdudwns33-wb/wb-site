import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

import worker from './worker-core.js';

const source = fs.readFileSync(new URL('./worker-core.js', import.meta.url), 'utf8');
const schema = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const migration = fs.readFileSync(new URL('./migrations/010_feedback_requests.sql', import.meta.url), 'utf8');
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
const identity = { taskId: 'task-a', feedbackDate: '2026-08-04', feedbackType: 'class_feedback', templateVersion: 'v1' };

// 자동 발송이 시도는 되지만(제출 즉시), Solapi 설정이 없는 기본 env라 항상 SEND_DISABLED로
// 조용히 막힌다 — 이 파일은 "제출" 흐름 자체(검증·소유권·멱등성)만 검증하고,
// 실제 발송 로직은 parent-feedback-send.test.mjs가 전담한다.
function seedStaff(db, id, name) {
  const now = Date.now();
  db.prepare('INSERT INTO staff (app,id,owner,data,updated_at,srv_at) VALUES (?,?,?,?,?,?)')
    .bind('task', id, id, JSON.stringify({ id, name, deleted: false }), now, now).run();
}
function seedToken(db, token, staffId) {
  db.prepare("INSERT INTO tokens (app,token,staff_id,created_at,revoked) VALUES ('task',?,?,?,0)")
    .bind(token, staffId, Date.now()).run();
}
function seedTask(db, id, owner, overrides = {}) {
  const now = Date.now();
  const data = {
    id, staffId: owner, taskKind: 'lesson_instruction', lessonFormVersion: 2,
    title: '[정규] 테스트학생(중2) — 국어 독해',
    studentId: 'student-test', studentName: '테스트학생', deleted: false,
    repeat: 'days', days: [1], start: '2026-01-01', end: '', scheduleStatus: 'confirmed',
    scheduleSlots: [{ days: [1], startTime: '10:00', endTime: '11:00' }],
    ...overrides
  };
  db.prepare('INSERT INTO tasks (app,id,owner,data,updated_at,srv_at) VALUES (?,?,?,?,?,?)')
    .bind('task', id, owner, JSON.stringify(data), now, now).run();
}

const fields = (overrides = {}) => ({
  contentText: '독해 지문 3개 풀이', plusText: '오답을 스스로 설명함', minusText: '어휘', ...overrides
});

async function call(db, path, body, envOverrides = {}) {
  const response = await worker.fetch(new Request('https://worker.example' + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app: 'task', ...body })
  }), { DB: db, TASK_ADMIN_SECRET: 'director-secret', CONSULT_ADMIN_SECRET: 'consult-secret', ...envOverrides });
  return { status: response.status, body: await response.json() };
}

test('the manager can list unresolved delivery checks independently of the ordinary list limit', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher', '합성 교사');
  seedToken(db, 'token-teacher', 'teacher');
  const insert = db.prepare(
    'INSERT INTO feedback_requests(app,request_key,task_id,owner,feedback_date,feedback_type,template_version,' +
    'body,body_hash,status,review_note,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'
  );
  for (const [id,date,status,note,at] of [
    ['fbr_old', '2026-11-26', 'content_approved_send_blocked','발송 결과를 자동으로 확인하지 못했습니다.',1],
    ['fbr_failed', '2026-12-02', 'content_approved_send_blocked','카카오 발송이 거절되었습니다.',2],
    ['fbr_cancelled', '2026-12-02', 'cancelled','접수 여부 확인 필요',3],
    ['fbr_approval', '2026-12-17', 'approval_waiting','',4],
    ['fbr_ledger', '2026-12-02', 'sent','',5],
    ['fbr_carrier', '2026-12-02', 'sent','접수 여부 확인 필요',6],
    ['fbr_edited', '2026-12-03', 'content_approved_send_blocked','',7]
  ]) insert.bind('task', id, 'task-' + id, 'teacher', date, 'class_feedback', 'v1','합성 문구','test',status,note,at,at).run();
  const hash = createHash('sha256').update(JSON.stringify({
    templateVersion:'v1',teacherName:'',studentName:'',contentText:'',plusText:'',minusText:''
  })).digest('hex');
  const ledger = db.prepare('INSERT INTO parent_feedback_sends(app,send_id,idempotency_key,feedback_request_key,student_id,' +
    'student_name,message_hash,status,provider_status_code,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  for (const [id,status,code,currentContent] of [
    ['fbr_ledger','unknown',null,true],['fbr_carrier','accepted','2000',true],['fbr_edited','unknown',null,false]
  ]) {
    ledger.bind('task','send-'+id,'once-'+id,id,'student','합성 학생',currentContent ? hash : '0'.repeat(64),status,code,8,10).run();
  }
  const auth = person('teacher','token-teacher');
  assert.equal((await call(db,'/feedback-review',{auth,action:'list',includeDeliveryChecks:true})).status,403);
  const { status, body } = await call(db,'/feedback-review',{auth:admin,action:'list',limit:1,includeDeliveryChecks:true});
  assert.equal(status,200);
  assert.deepEqual(body.requests.map(row=>row.requestKey),['fbr_approval']);
  assert.deepEqual(body.deliveryChecks.map(row=>row.requestKey),['fbr_ledger','fbr_old']);
  assert.equal(body.deliveryChecks[0].deliveryUpdatedAt,10);
  assert.deepEqual(body.deliveryChecks.map(row=>row.canCheckDelivery),[true,false]);
  assert.equal(body.deliveryChecksMore,false);
  const listing = source.slice(source.indexOf('async function listFeedbackDeliveryChecks('),
    source.indexOf('\n}', source.indexOf('async function listFeedbackDeliveryChecks(')));
  assert.doesNotMatch(listing,/review_note LIKE/, 'D1 limits multi-byte prefix patterns; compare literal prefixes');
});

test('schema and migrations are additive and restrict states', () => {
  for (const sql of [schema, migration]) {
    assert.match(sql, /CREATE TABLE IF NOT EXISTS feedback_requests/);
    for (const status of ['approval_waiting', 'content_approved_send_blocked', 'revision_requested', 'cancelled']) {
      assert.ok(sql.includes("'" + status + "'"));
    }
    assert.doesNotMatch(sql, /DROP TABLE|DELETE FROM/i);
  }
  assert.doesNotMatch(migration017, /DROP TABLE|DELETE FROM/i);
  assert.doesNotMatch(migration021, /DROP TABLE|DELETE FROM/i);
  assert.match(migration021, /ALTER TABLE feedback_requests ADD COLUMN student_id/);
  assert.doesNotMatch(migration051, /DROP TABLE|DELETE FROM|UPDATE feedback_requests/i);
  for (const column of ['subject_text', 'homework_text', 'comment_text']) {
    assert.match(migration051, new RegExp('ALTER TABLE feedback_requests ADD COLUMN ' + column));
    assert.match(schema, new RegExp(column + '\\s+TEXT'));
  }
  assert.doesNotMatch(migration067, /DROP TABLE|DELETE FROM|UPDATE feedback_requests/i);
  assert.match(migration067, /ALTER TABLE feedback_requests ADD COLUMN notice_text/);
  assert.match(schema, /notice_text\s+TEXT/);
});

test('v2 submission accepts only the exact fixed template and stores its structured variables', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-v2', 'teacher-a', { subject: '국어' });
  const identityV2 = {
    taskId: 'task-v2', feedbackDate: '2026-08-27', feedbackType: 'class_feedback', templateVersion: 'v2'
  };
  const structured = {
    contentText: '비문학 지문의 중심 내용 찾기', homeworkText: '어휘 10개 복습',
    commentText: '근거를 찾아 자신의 생각을 설명하는 태도가 인상적이었습니다.', plusText: '', minusText: ''
  };
  const message = '안녕하세요, WB 웩슬러브레인센터(독해력학원) 입니다.\n\n' +
    '테스트학생 학생의 오늘 수업 피드백을 정리해 보내드립니다.\n\n' +
    '- 일시 : 2026년 8월 27일\n\n- 과목 : 국어\n\n' +
    '- 수업내용 · 진도 : ' + structured.contentText + '\n\n' +
    '- 과제 : ' + structured.homeworkText + '\n\n- 코멘트 : ' + structured.commentText + '\n\n' +
    '문의 사항이 있으시면 학원으로 연락부탁드립니다. 감사합니다.';
  const auth = person('teacher-a', 'token-a');
  let result = await call(db, '/feedback-request', { auth, ...identityV2, message, ...structured });
  assert.equal(result.status, 200);
  assert.equal(result.body.request.templateVersion, 'v2');
  assert.equal(result.body.request.subjectText, '국어');
  assert.equal(result.body.request.homeworkText, structured.homeworkText);
  assert.equal(result.body.request.commentText, structured.commentText);

  result = await call(db, '/feedback-request', {
    auth, ...identityV2, message: message.replace('정리해 보내드립니다.', '보내드립니다.'), ...structured
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'FEEDBACK_TEMPLATE_MISMATCH');

  result = await call(db, '/feedback-request', {
    auth, ...identityV2,
    message: message.replace('입니다.\n\n테스트학생', '입니다.\n테스트학생'),
    ...structured
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'FEEDBACK_TEMPLATE_MISMATCH', '승인 템플릿의 빈 줄 하나가 빠져도 거부해야 한다');
});

test('a linked makeup and its regular lesson share one feedback request', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-a', 'teacher-a', { subject: '수학' });
  seedTask(db, 'makeup-task', 'teacher-a', {
    subject: '수학', lessonInstanceType: 'makeup', makeupSourceTaskId: 'task-a',
    title: '[수업] 테스트학생(중2) — 수학 독해'
  });
  const auth = person('teacher-a', 'token-a');
  const identityV2 = {
    feedbackDate: '2026-09-10', feedbackType: 'class_feedback', templateVersion: 'v2'
  };
  const structured = {
    subjectText: '수학', contentText: '같은 교재의 오답 풀이', homeworkText: '교재 12쪽 복습',
    commentText: '풀이 과정을 차분하게 정리했습니다.', plusText: '', minusText: ''
  };
  const message = '안녕하세요, WB 웩슬러브레인센터(독해력학원) 입니다.\n\n' +
    '테스트학생 학생의 오늘 수업 피드백을 정리해 보내드립니다.\n\n' +
    '- 일시 : 2026년 9월 10일\n\n- 과목 : 수학\n\n' +
    '- 수업내용 · 진도 : ' + structured.contentText + '\n\n' +
    '- 과제 : ' + structured.homeworkText + '\n\n- 코멘트 : ' + structured.commentText + '\n\n' +
    '문의 사항이 있으시면 학원으로 연락부탁드립니다. 감사합니다.';

  const makeupResult = await call(db, '/feedback-request', {
    auth, taskId: 'makeup-task', ...identityV2, message, ...structured
  });
  assert.equal(makeupResult.status, 200, JSON.stringify(makeupResult.body));
  assert.equal(makeupResult.body.request.taskId, 'task-a');

  const regularResult = await call(db, '/feedback-request', {
    auth, taskId: 'task-a', ...identityV2, message, ...structured
  });
  assert.equal(regularResult.status, 200, JSON.stringify(regularResult.body));
  assert.equal(regularResult.body.idempotent, true);
  assert.equal(regularResult.body.request.requestKey, makeupResult.body.request.requestKey);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM feedback_requests WHERE app='task'").first().count, 1);

  // 같은 학생이어도 대강 담당자가 다르면 원수업 요청과 절대 합치지 않는다.
  seedStaff(db, 'teacher-b', '대강선생님'); seedToken(db, 'token-b', 'teacher-b');
  seedTask(db, 'substitute-makeup', 'teacher-b', {
    subject: '수학', lessonInstanceType: 'makeup', makeupSourceTaskId: 'task-a'
  });
  const substitute = await call(db, '/feedback-request', {
    auth: person('teacher-b', 'token-b'), taskId: 'substitute-makeup', ...identityV2, message, ...structured
  });
  assert.equal(substitute.status, 200, JSON.stringify(substitute.body));
  assert.equal(substitute.body.request.taskId, 'substitute-makeup');
  assert.equal(substitute.body.request.owner, 'teacher-b');
  assert.notEqual(substitute.body.request.requestKey, regularResult.body.request.requestKey);
});

test('v2 submission uses an optional client subject and only legacy requests fall back to the task subject', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-v2-custom', 'teacher-a', { subject: '국어' });
  const identityV2 = {
    taskId: 'task-v2-custom', feedbackDate: '2026-08-28',
    feedbackType: 'class_feedback', templateVersion: 'v2'
  };
  const auth = person('teacher-a', 'token-a');
  const structured = {
    subjectText: '국어 독해 · 비문학', contentText: '비문학 지문의 중심 내용 찾기',
    homeworkText: '어휘 10개 복습', commentText: '근거를 찾아 차분하게 설명했습니다.',
    plusText: '', minusText: ''
  };
  const message = '안녕하세요, WB 웩슬러브레인센터(독해력학원) 입니다.\n\n' +
    '테스트학생 학생의 오늘 수업 피드백을 정리해 보내드립니다.\n\n' +
    '- 일시 : 2026년 8월 28일\n\n- 과목 : ' + structured.subjectText + '\n\n' +
    '- 수업내용 · 진도 : ' + structured.contentText + '\n\n' +
    '- 과제 : ' + structured.homeworkText + '\n\n- 코멘트 : ' + structured.commentText + '\n\n' +
    '문의 사항이 있으시면 학원으로 연락부탁드립니다. 감사합니다.';
  let result = await call(db, '/feedback-request', { auth, ...identityV2, message, ...structured });
  assert.equal(result.status, 200);
  assert.equal(result.body.request.subjectText, structured.subjectText);
  assert.equal(db.prepare('SELECT subject_text FROM feedback_requests WHERE request_key=?')
    .bind(result.body.request.requestKey).first().subject_text, structured.subjectText);

  result = await call(db, '/feedback-request', {
    auth, ...identityV2, message, ...structured, subjectText: ''
  });
  assert.equal(result.status, 400, '명시적으로 빈 과목은 수업 과목으로 조용히 대체하면 안 된다');

  result = await call(db, '/feedback-request', {
    auth, ...identityV2, message, ...structured, subjectText: '과'.repeat(81)
  });
  assert.equal(result.status, 413);
});

test('V4/V5 accept no homework, reject hidden sections, preserve exact preview and history', async () => {
  for (const version of ['v4', 'v5']) {
    const db = new TestD1();
    seedStaff(db, 'teacher-a', '가상강사'); seedToken(db, 'token-a', 'teacher-a');
    seedTask(db, 'task-optional', 'teacher-a', { subject: '수학' });
    const fields = { subjectText: '수학', contentText: '개념 복습', homeworkText: ' \n\u200b', commentText: '차분히 참여했습니다.', noticeText: version === 'v5' ? '교재 준비' : '', plusText: '', minusText: '' };
    const message = '안녕하세요, WB 웩슬러브레인센터(독해력학원) 입니다.\n\n테스트학생 학생의 오늘 수업 피드백을 정리해 보내드립니다.\n\n' +
      '- 일시 : 2026년 9월 15일\n\n- 과목 : 수학\n\n- 수업내용 · 진도 : 개념 복습\n\n- 코멘트 : 차분히 참여했습니다.' +
      (version === 'v5' ? '\n\n- 안내사항 : 교재 준비' : '') + '\n\n\n문의 사항이 있으시면 학원으로 연락부탁드립니다. 감사합니다.';
    const body = { auth: person('teacher-a', 'token-a'), taskId: 'task-optional', feedbackDate: '2026-09-15', templateVersion: version, message, ...fields };
    const result = await call(db, '/feedback-request', body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.request.templateVersion, version);
    assert.equal(result.body.request.homeworkText, '');
    const stored = db.prepare('SELECT body FROM feedback_requests WHERE request_key=?').bind(result.body.request.requestKey).first();
    assert.equal(stored.body, message);
    assert.equal((await call(db, '/feedback-request', { ...body, message: message.replace('\n\n\n문의', '\n\n문의') })).body.code, 'FEEDBACK_TEMPLATE_MISMATCH');
    assert.equal((await call(db, '/feedback-request', { ...body, homeworkText: '복습' })).body.code, 'FEEDBACK_TEMPLATE_HOMEWORK_VERSION_MISMATCH');
    if (version === 'v4') assert.equal((await call(db, '/feedback-request', { ...body, noticeText: '안내' })).body.code, 'FEEDBACK_TEMPLATE_NOTICE_VERSION_MISMATCH');
  }
});

test('v3 submission preserves the approved blank lines and stores all seven template variables', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-v3', 'teacher-a', { subject: '국어' });
  const identityV3 = {
    taskId: 'task-v3', feedbackDate: '2026-09-07', feedbackType: 'class_feedback', templateVersion: 'v3'
  };
  const structured = {
    subjectText: '국어', contentText: '비문학 지문의 중심 내용 찾기', homeworkText: '어휘 10개 복습',
    commentText: '근거를 찾아 차분하게 설명했습니다.', noticeText: '다음 수업에 교재를 준비해 주세요.',
    plusText: '', minusText: ''
  };
  const message = '안녕하세요, WB 웩슬러브레인센터(독해력학원) 입니다.\n\n' +
    '테스트학생 학생의 오늘 수업 피드백을 정리해 보내드립니다.\n\n' +
    '- 일시 : 2026년 9월 7일\n\n- 과목 : ' + structured.subjectText + '\n\n' +
    '- 수업내용 · 진도 : ' + structured.contentText + '\n\n' +
    '- 과제 : ' + structured.homeworkText + '\n\n- 코멘트 : ' + structured.commentText + '\n\n' +
    '- 안내사항 : ' + structured.noticeText + '\n\n\n' +
    '문의 사항이 있으시면 학원으로 연락부탁드립니다. 감사합니다.';
  const auth = person('teacher-a', 'token-a');
  let result = await call(db, '/feedback-request', { auth, ...identityV3, message, ...structured });
  assert.equal(result.status, 200);
  assert.equal(result.body.request.templateVersion, 'v3');
  assert.equal(result.body.request.noticeText, structured.noticeText);
  const stored = db.prepare('SELECT notice_text FROM feedback_requests WHERE request_key=?')
    .bind(result.body.request.requestKey).first();
  assert.equal(stored.notice_text, structured.noticeText);

  result = await call(db, '/feedback-request', {
    auth, ...identityV3, message: message.replace('\n\n\n문의', '\n\n문의'), ...structured
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'FEEDBACK_TEMPLATE_MISMATCH', '안내사항 뒤 빈 줄 두 개도 검수 본문의 일부다');
});

test('v3 comment and exact preview remove format controls consistently before storage and hashing', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-v3-format', 'teacher-a', { subject: '국어' });
  const rawComment = '근\u00AD거를 찾아 차\u200B분하게 설명했습니다.';
  const cleanComment = '근거를 찾아 차분하게 설명했습니다.';
  const noticeText = '다음 수업에 교재를 준비해 주세요.';
  const message = '안녕하세요, WB 웩슬러브레인센터(독해력학원) 입니다.\n\n' +
    '테스트학생 학생의 오늘 수업 피드백을 정리해 보내드립니다.\n\n' +
    '- 일시 : 2026년 9월 11일\n\n- 과목 : 국어\n\n' +
    '- 수업내용 · 진도 : 지문 풀이\n\n- 과제 : 복습\n\n' +
    '- 코멘트 : ' + rawComment + '\n\n- 안내사항 : ' + noticeText + '\n\n\n' +
    '문의 사항이 있으시면 학원으로 연락부탁드립니다. 감사합니다.';
  const request = {
    auth: person('teacher-a', 'token-a'), taskId: 'task-v3-format', feedbackDate: '2026-09-11',
    feedbackType: 'class_feedback', templateVersion: 'v3', subjectText: '국어', contentText: '지문 풀이',
    homeworkText: '복습', commentText: rawComment, noticeText, plusText: '', minusText: ''
  };
  let result = await call(db, '/feedback-request', { ...request, message });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.request.commentText, cleanComment);
  assert.ok(!/[\u00ad\u200b]/i.test(result.body.request.message));
  const stored = db.prepare('SELECT body,comment_text FROM feedback_requests WHERE request_key=?')
    .bind(result.body.request.requestKey).first();
  assert.equal(stored.comment_text, cleanComment);
  assert.ok(!/[\u00ad\u200b]/i.test(stored.body));

  result = await call(db, '/feedback-request', {
    ...request, feedbackDate: '2026-09-12',
    message: message.replace('2026년 9월 11일', '2026년 9월 12일').replace('차\u200B분하게', '다르게')
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'FEEDBACK_TEMPLATE_MISMATCH');
});

test('v3 requires noticeText, v2 rejects non-empty noticeText, and unknown template versions fail closed', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-template-policy', 'teacher-a', { subject: '국어' });
  const auth = person('teacher-a', 'token-a');
  const structured = {
    subjectText: '국어', contentText: '지문 풀이', homeworkText: '복습', commentText: '잘 참여했습니다.',
    plusText: '', minusText: ''
  };
  let result = await call(db, '/feedback-request', {
    auth, taskId: 'task-template-policy', feedbackDate: '2026-09-07', feedbackType: 'class_feedback',
    templateVersion: 'v3', message: '임의 문구', ...structured, noticeText: ''
  });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /안내사항/);

  result = await call(db, '/feedback-request', {
    auth, taskId: 'task-template-policy', feedbackDate: '2026-09-10', feedbackType: 'class_feedback',
    templateVersion: 'v3', message: '임의 문구', ...structured,
    noticeText: '\u00AD\u061C\u180E\u200B\u200F\u202A\u202E\u2060\u2066\u2069\uFEFF'
  });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /안내사항/, '보이지 않는 Unicode 제어문자만으로 안내사항을 채울 수 없다');

  result = await call(db, '/feedback-request', {
    auth, taskId: 'task-template-policy', feedbackDate: '2026-09-08', feedbackType: 'class_feedback',
    templateVersion: 'v2', message: '임의 문구', ...structured, noticeText: '준비물 안내'
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'FEEDBACK_TEMPLATE_NOTICE_VERSION_MISMATCH');

  result = await call(db, '/feedback-request', {
    auth, taskId: 'task-template-policy', feedbackDate: '2026-09-09', feedbackType: 'class_feedback',
    templateVersion: 'v6', message: '임의 문구', ...structured
  });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /templateVersion/);
});

test('feedback submission delegates all real sending to the dedicated send module', () => {
  const start = source.indexOf('학부모 피드백 — 항목 제출 + 실제 발송');
  const end = source.indexOf('인강 커리큘럼 자동 가져오기');
  const feedbackSource = source.slice(start, end);
  // Solapi 호출·전화번호·템플릿ID를 이 구간에 직접 두지 않는다 — 전부 parent-feedback-send.js로 위임한다.
  assert.doesNotMatch(feedbackSource, /api\.solapi\.com|SOLAPI_[A-Z_]+|phoneNumber|recipientPhone/i);
  assert.doesNotMatch(source, /https:\/\/api\.solapi\.com/);
  assert.match(source, /from '.\/parent-feedback-send\.js'/);
  assert.match(feedbackSource, /attemptParentFeedbackSend/);
});

test('authentication and cross-owner task access are enforced', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedStaff(db, 'teacher-b', '박선생'); seedToken(db, 'token-b', 'teacher-b');
  seedTask(db, 'task-a', 'teacher-a');
  let result = await call(db, '/feedback-request', { ...identity, message: '오늘 수업 내용입니다.', ...fields() });
  assert.equal(result.status, 401);
  result = await call(db, '/feedback-request', { auth: person('teacher-b', 'token-b'), ...identity, message: '오늘 수업 내용입니다.', ...fields() });
  assert.equal(result.status, 403);
  result = await call(db, '/feedback-review', { auth: person('teacher-a', 'token-a'), action: 'list' });
  assert.equal(result.status, 403);
});

test('feedback submission requires an exact structured lesson task identity', async () => {
  for (const overrides of [
    { id: 'different-task' },
    { staffId: 'teacher-b' },
    { taskKind: undefined, lessonFormVersion: undefined, intakeVersion: undefined, title: '[수업] 제목만 위조' }
  ]) {
    const db = new TestD1();
    seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
    seedTask(db, 'task-a', 'teacher-a', overrides);
    const result = await call(db, '/feedback-request', {
      auth: person('teacher-a', 'token-a'), ...identity, message: '오늘 수업 내용입니다.', ...fields()
    });
    assert.equal(result.status, 409);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM feedback_requests WHERE app='task'").first().count, 0);
  }
});

test('submitting without content/plus/minus text is rejected', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-a', 'teacher-a');
  const auth = person('teacher-a', 'token-a');
  for (const missing of ['contentText', 'plusText', 'minusText']) {
    const body = { auth, ...identity, message: 'm', ...fields({ [missing]: '' }) };
    const result = await call(db, '/feedback-request', body);
    assert.equal(result.status, 400, missing);
  }
});

test('submission resolves teacher name from the staff table, not from client input', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-a', 'teacher-a');
  const result = await call(db, '/feedback-request', {
    auth: person('teacher-a', 'token-a'), ...identity, message: '오늘 수업 내용입니다.',
    teacherName: '가짜이름', ...fields()
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.request.teacherName, '김남기', '클라이언트가 보낸 teacherName은 무시되고 서버가 staff 테이블에서 찾은 이름을 쓴다');
  assert.equal(result.body.request.studentId, 'student-test', '수신자 결합에는 지시서의 stable studentId를 저장한다');
  assert.equal(result.body.request.studentName, '테스트학생', '지시서 제목/필드에서 학생 이름을 뽑는다');
});

test('legacy lesson without stable studentId cannot create a parent-sendable feedback row', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-a', 'teacher-a', { studentId: '' });
  const result = await call(db, '/feedback-request', {
    auth: person('teacher-a', 'token-a'), ...identity, message: '오늘 수업 내용입니다.', ...fields()
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'STUDENT_ID_REQUIRED');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM feedback_requests WHERE app='task'").first().count, 0);
});

test('duplicate submit is idempotent and content update invalidates approval', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-a', 'teacher-a');
  const submit = { auth: person('teacher-a', 'token-a'), ...identity, message: '오늘 수업 내용을 잘 이해했습니다.', ...fields() };
  let result = await call(db, '/feedback-request', submit);
  assert.equal(result.status, 200);
  assert.equal(result.body.request.revision, 1);
  assert.match(result.body.request.bodyHash, /^[a-f0-9]{64}$/);
  const key = result.body.request.requestKey;

  result = await call(db, '/feedback-request', submit);
  assert.equal(result.status, 200);
  assert.equal(result.body.idempotent, true);
  assert.equal(result.body.request.revision, 1);

  result = await call(db, '/feedback-request', { ...submit, message: '수정한 수업 피드백 문구입니다.' });
  assert.equal(result.status, 200);
  assert.equal(result.body.request.revision, 2);
  assert.equal(result.body.request.reviewedAt, null);
  assert.equal(result.body.request.reviewNote === '' || typeof result.body.request.reviewNote === 'string', true);

  // Solapi가 설정되지 않은 기본 env이므로 발송은 항상 막히고, 문구 상태는 sent가 아니어야 한다
  assert.notEqual(result.body.request.status, 'sent');
});

test('director can list, request revision, and stale reviews are rejected', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기');
  seedTask(db, 'task-a', 'teacher-a');
  let result = await call(db, '/feedback-request', { auth: admin, ...identity, message: '검토가 필요한 문구입니다.', ...fields() });
  const key = result.body.request.requestKey;
  result = await call(db, '/feedback-review', { auth: admin, action: 'list' });
  assert.equal(result.status, 200);
  assert.equal(result.body.requests.length, 1);
  result = await call(db, '/feedback-review', {
    auth: admin, action: 'request_revision', requestKey: key, revision: 1, note: '학습 내용을 더 구체적으로 적어 주세요.'
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.request.status, 'revision_requested');
  assert.equal(db.database.prepare(
    'SELECT reviewed_by FROM feedback_requests WHERE app=? AND request_key=?'
  ).get('task', key).reviewed_by, 'director');
  result = await call(db, '/feedback-review', { auth: admin, action: 'approve_content', requestKey: key, revision: 2 });
  assert.equal(result.status, 409);
});

test('allowlisted manager feedback review records the authenticated staff id', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '담당선생님');
  seedStaff(db, 'manager-a', '관리선생님');
  seedToken(db, 'manager-token', 'manager-a');
  seedTask(db, 'task-a', 'teacher-a');
  let result = await call(db, '/feedback-request', {
    auth: admin, ...identity, message: '관리 담당이 검토할 문구입니다.', ...fields()
  });
  const key = result.body.request.requestKey;
  db.database.prepare(
    "UPDATE feedback_requests SET status='approval_waiting', reviewed_at=NULL, reviewed_by=NULL WHERE app=? AND request_key=?"
  ).run('task', key);
  result = await call(db, '/feedback-review', {
    auth: person('manager-a', 'manager-token'), action: 'approve_content', requestKey: key, revision: 1
  }, { TASK_MANAGER_STAFF_IDS: 'manager-a' });
  assert.equal(result.status, 200);
  assert.equal(result.body.request.status, 'content_approved_send_blocked');
  assert.equal(db.database.prepare(
    'SELECT reviewed_by FROM feedback_requests WHERE app=? AND request_key=?'
  ).get('task', key).reviewed_by, 'manager-a');
});

test('resubmitting unchanged content while revision_requested is rejected; changed content clears the note', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-a', 'teacher-a');
  const auth = person('teacher-a', 'token-a');
  const original = { auth, ...identity, message: 'Original feedback.', ...fields() };

  let result = await call(db, '/feedback-request', original);
  const key = result.body.request.requestKey;
  result = await call(db, '/feedback-review', {
    auth: admin, action: 'request_revision', requestKey: key, revision: 1, note: 'Make the result specific.'
  });
  assert.equal(result.body.request.status, 'revision_requested');

  result = await call(db, '/feedback-request', original);
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'REVISION_UNCHANGED');
  assert.equal(result.body.request.reviewNote, 'Make the result specific.');
  assert.equal(result.body.request.revision, 1);

  result = await call(db, '/feedback-request', { ...original, message: 'Revised feedback with a specific result.' });
  assert.equal(result.status, 200);
  assert.equal(result.body.request.revision, 2);
  // 제출 즉시 발송을 다시 시도하므로(기본 env는 Solapi 미설정), 예전 수정요청 사유 대신
  // "왜 아직 안 나갔는지"로 review_note가 바뀐다 — 빈 문자열로 남지 않는다.
  assert.notEqual(result.body.request.reviewNote, 'Make the result specific.');
  assert.notEqual(result.body.request.status, 'sent');
});

test('cancel is idempotent and increments revision once', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-a', 'teacher-a');
  const base = { auth: person('teacher-a', 'token-a'), ...identity };
  let result = await call(db, '/feedback-request', { ...base, message: '취소할 문구입니다.', ...fields() });
  assert.equal(result.body.request.revision, 1);
  result = await call(db, '/feedback-request', { ...base, action: 'cancel' });
  assert.equal(result.body.request.status, 'cancelled');
  assert.equal(result.body.request.revision, 2);
  result = await call(db, '/feedback-request', { ...base, action: 'cancel' });
  assert.equal(result.body.idempotent, true);
  assert.equal(result.body.request.revision, 2);
});

test('teacher list is own-scope and exposes review status and note', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedStaff(db, 'teacher-b', '박선생'); seedToken(db, 'token-b', 'teacher-b');
  seedTask(db, 'task-a', 'teacher-a');
  seedTask(db, 'task-b', 'teacher-b', {
    days: [2], scheduleSlots: [{ days: [2], startTime: '10:00', endTime: '11:00' }]
  });

  let own = await call(db, '/feedback-request', { auth: person('teacher-a', 'token-a'), ...identity, message: 'teacher a feedback', ...fields() });
  const ownKey = own.body.request.requestKey;
  await call(db, '/feedback-review', { auth: admin, action: 'request_revision', requestKey: ownKey, revision: 1, note: 'Add the lesson result.' });
  await call(db, '/feedback-request', {
    auth: person('teacher-b', 'token-b'), taskId: 'task-b', feedbackDate: identity.feedbackDate,
    feedbackType: identity.feedbackType, templateVersion: identity.templateVersion, message: 'teacher b feedback', ...fields()
  });

  own = await call(db, '/feedback-request', { auth: person('teacher-a', 'token-a'), action: 'list' });
  assert.equal(own.status, 200);
  assert.equal(own.body.requests.length, 1);
  assert.equal(own.body.requests[0].owner, 'teacher-a');
  assert.equal(own.body.requests[0].status, 'revision_requested');
  assert.equal(own.body.requests[0].reviewNote, 'Add the lesson result.');

  const adminList = await call(db, '/feedback-request', { auth: admin, action: 'list' });
  assert.equal(adminList.status, 403);
});

test('a task without a resolvable student name in the title cannot be submitted', async () => {
  const db = new TestD1();
  seedStaff(db, 'teacher-a', '김남기'); seedToken(db, 'token-a', 'teacher-a');
  seedTask(db, 'task-a', 'teacher-a', { title: '[정규]', studentName: '' });
  const result = await call(db, '/feedback-request', {
    auth: person('teacher-a', 'token-a'), ...identity, message: '오늘 수업 내용입니다.', ...fields()
  });
  assert.equal(result.status, 409);
});
