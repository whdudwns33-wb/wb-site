import { studentChangeActorKey, studentChangeEventId, studentChangeEventStatement } from './student-change.js';
import { renamedLessonTask } from './student-name-sync.js';
import { buildLessonTask } from './lesson-create.js';
import { bookOrderStudentIdsForAuth } from './book-order-student-scope.js';
import { isTaskWriteCasConflict, taskWriteCasGuardStatement } from './task-write-cas.js';
import { isMakeupLifecycleConflict, prepareMakeupLifecycleCleanup } from './makeup-lifecycle.js';
import {
  assertStudentLessonScheduleAvailable,
  studentScheduleConflictPayload
} from './student-schedule-conflict.js';
import {
  readStudentScheduleRevisionSnapshot,
  studentScheduleRevisionCasStatements
} from './student-schedule-revision.js';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const NEW_STUDENT_ID = /^[1-9]\d{7}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const YEAR_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_DOCUMENT_BYTES = 512 * 1024;
const MAX_STUDENTS = 2000;
const MAX_BOOK_STUDENTS = 5000;
const ROSTER_SUBJECTS = new Set([
  '국어', '영어', '수학', '사회', '과학', '독해사고력', '독해력수업', '독해력훈련', '사고력수학', '질답', '클리닉'
]);
const SUBSCRIPTION_TYPES = new Set(['assessment', 'studyforce', 'readers']);
const SUBSCRIPTION_LABELS = Object.freeze({ assessment: '검사구독', studyforce: '스터디포스구독', readers: '리더스 구독' });
const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function nextMonthForDate(value) {
  const [year, monthValue] = String(value || '').slice(0, 7).split('-').map(Number);
  const monthIndex = year * 12 + monthValue;
  return String(Math.floor(monthIndex / 12)) + '-' + String(monthIndex % 12 + 1).padStart(2, '0');
}

function rosterTransition(student) {
  const match = String(student && student.reason || '').match(/^(휴원|퇴원)\s+(\d{4}-\d{2}-\d{2})(?:\s*·\s*(.*))?$/);
  if (!match) return null;
  return { operation: match[1] === '휴원' ? 'leave' : 'withdrawal', effectiveDate: match[2], note: match[3] || '' };
}

function isLessonTask(value) {
  return !!value && (value.taskKind === 'lesson_instruction' || value.lessonFormVersion || value.intakeVersion);
}

function isRegularLessonTask(value) {
  return isLessonTask(value) && String(value.lessonInstanceType || '') !== 'makeup' &&
    String(value.lessonInstanceType || '') !== 'subscription' && !String(value.makeupCaseId || '').trim();
}

function clockMinute(value) {
  const normalized = String(value || '').trim();
  if (!HHMM.test(normalized)) return null;
  const [hour, minute] = normalized.split(':').map(Number);
  return hour * 60 + minute;
}

function subscriptionForStudent(student, type) {
  return (Array.isArray(student && student.subscriptions) ? student.subscriptions : [])
    .find(item => item && item.type === type) || null;
}

function subscriptionSessionTask(student, staff, input, now, actorRole) {
  const type = String(input.subscriptionType || '');
  const label = SUBSCRIPTION_LABELS[type];
  if (!label) fail('subscriptionType', '구독 프로그램을 확인해 주세요');
  const date = isoDate(input.date, 'date');
  const startTime = text(input.startTime, 'startTime', 5, false);
  const endTime = text(input.endTime, 'endTime', 5, false);
  const startMinute = clockMinute(startTime);
  const endMinute = clockMinute(endTime);
  if (startMinute == null || endMinute == null || endMinute <= startMinute) {
    fail('time', '시작·종료 시간을 올바르게 입력해 주세요');
  }
  const requestId = id(input.requestId, 'requestId');
  const memo = text(String(input.memo || ''), 'memo', 1600, true);
  const taskId = 'subscription_' + requestId;
  const day = new Date(date + 'T00:00:00Z').getUTCDay();
  const title = label + ' 수업';
  const scheduleText = startTime + '-' + endTime;
  return {
    id: taskId,
    groupId: 'subscription-' + type + '-' + student.id,
    staffId: staff.id,
    title: '[수업] ' + student.name + ' (' + (student.grade || '학년 미지정') + ') — ' + title,
    detail: [label, date, scheduleText].join(' · '),
    guide: '■ 구독 프로그램\n' + label + '\n\n■ 전달 메모\n' + (memo || '없음'),
    steps: [
      '지난 수업·진행 내용 확인', '오늘 진행할 내용 확인', '구독 수업 진행',
      '학습 반응·결과 확인', '실제 진행 내용과 특이사항 기록'
    ].map((stepLabel, index) => ({ id: taskId + '-step-' + (index + 1), label: stepLabel })),
    target: 0, unit: '건', time: startTime, priority: 'normal', repeat: 'once', days: [day],
    start: date, end: '', carry: false, origin: actorRole, createdAt: now, updatedAt: now, deleted: false,
    studentId: student.id, studentName: student.name, grade: student.grade || '', subject: label,
    className: '', lessonRole: title, lessonHours: '', scheduleText,
    scheduleSlots: [{ slotId: 'slot-1', days: [day], startTime, endTime, lessonHours: '', validFrom: date,
      validTo: date, lessonRole: title, status: 'normal' }],
    scheduleStatus: 'confirmed', scheduleReviewReason: '', materials: '없음', onlineProgram: '없음',
    onlinePrograms: [], homework: '없음', studentTraits: '없음', goal: '없음', parentRequest: '없음',
    adminRequest: memo || '없음', taskKind: 'lesson_instruction', lessonFormVersion: 1, intakeVersion: 1,
    lessonRevision: 1, intakeSource: 'subscription_session', lessonInstanceType: 'subscription',
    subscriptionType: type, subscriptionStartDate: subscriptionForStudent(student, type).startDate,
    createdByScope: actorRole
  };
}

async function activeStaffRecord(env, app, staffId) {
  if (!SAFE_ID.test(String(staffId || ''))) return null;
  const row = await env.DB.prepare('SELECT data FROM staff WHERE app=? AND id=? LIMIT 1').bind(app, staffId).first();
  if (!row) return null;
  try {
    const data = JSON.parse(row.data || '{}');
    return data && !data.deleted && String(data.name || '').trim() ? { id: String(staffId), name: String(data.name).trim() } : null;
  } catch (error) { return null; }
}

function randomEightDigitStudentId() {
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);
  return String(10000000 + Math.floor((values[0] / 4294967296) * 90000000));
}

export function allocateNewStudentId(reservedIds, makeCandidate = randomEightDigitStudentId) {
  if (!(reservedIds instanceof Set) || typeof makeCandidate !== 'function') {
    throw new Error('STUDENT_ID_GENERATION_INVALID');
  }
  for (let attempt = 0; attempt < 128; attempt++) {
    const candidate = String(makeCandidate());
    if (NEW_STUDENT_ID.test(candidate) && !reservedIds.has(candidate)) {
      reservedIds.add(candidate);
      return candidate;
    }
  }
  throw new Error('STUDENT_ID_GENERATION_FAILED');
}

function isBoardingLockError(error) {
  return /BOARDING_LOCK/.test(String(error && error.message || error || ''));
}

function isActiveBookOrderConflictError(error) {
  return /ACTIVE_BOOK_ORDER_CONFLICT/.test(String(error && error.message || error || ''));
}

function fail(path, message) {
  throw new Error(path + ': ' + message);
}

function record(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, '객체여야 합니다');
  return value;
}

function shape(value, required, optional, path) {
  record(value, path);
  const allowed = new Set(required.concat(optional || []));
  required.forEach(key => {
    if (!Object.prototype.hasOwnProperty.call(value, key)) fail(path + '.' + key, '필수 항목입니다');
  });
  Object.keys(value).forEach(key => {
    if (!allowed.has(key)) fail(path + '.' + key, '허용되지 않은 항목입니다');
  });
}

function text(value, path, max, empty) {
  if (typeof value !== 'string') fail(path, '문자열이어야 합니다');
  const normalized = value.trim();
  if (!empty && !normalized) fail(path, '비어 있을 수 없습니다');
  if (normalized.length > max) fail(path, max + '자를 넘을 수 없습니다');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized)) fail(path, '제어 문자를 포함할 수 없습니다');
  return normalized;
}

function id(value, path) {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) fail(path, '올바른 ID가 아닙니다');
  return value;
}

function isoDate(value, path) {
  const result = text(value, path, 10, false);
  const parsed = new Date(result + 'T00:00:00Z');
  if (!ISO_DATE.test(result) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== result) {
    fail(path, 'YYYY-MM-DD 형식의 실제 날짜여야 합니다');
  }
  return result;
}

function month(value, path, empty) {
  const result = text(value, path, 7, empty);
  if (result && !YEAR_MONTH.test(result)) fail(path, 'YYYY-MM 형식이어야 합니다');
  return result;
}

function optionalIsoDate(value, path) {
  if (typeof value !== 'string') fail(path, '문자열이어야 합니다');
  return value.trim() ? isoDate(value, path) : '';
}

function phone(value, path) {
  const result = text(value, path, 30, true);
  if (!result) return '';
  const digits = result.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15 || /[^0-9+()\-\s]/.test(result)) {
    fail(path, '8~15자리 연락처를 확인해 주세요');
  }
  return result;
}

function subjects(value, path) {
  if (!Array.isArray(value) || value.length > ROSTER_SUBJECTS.size) {
    fail(path, '등록과목 배열을 확인해 주세요');
  }
  const result = value.map((item, index) => text(item, path + '[' + index + ']', 20, false));
  if (new Set(result).size !== result.length) fail(path, '중복 과목이 있습니다');
  if (result.some(item => !ROSTER_SUBJECTS.has(item))) fail(path, '등록할 수 없는 과목이 있습니다');
  return result;
}

function subscriptions(value, path) {
  if (!Array.isArray(value) || value.length > SUBSCRIPTION_TYPES.size) {
    fail(path, '구독 프로그램 배열을 확인해 주세요');
  }
  const seen = new Set();
  return value.map((item, index) => {
    const itemPath = path + '[' + index + ']';
    shape(item, ['type', 'startDate'], [], itemPath);
    const type = text(item.type, itemPath + '.type', 20, false);
    if (!SUBSCRIPTION_TYPES.has(type)) fail(itemPath + '.type', '등록할 수 없는 구독 프로그램입니다');
    if (seen.has(type)) fail(path, '중복 구독 프로그램이 있습니다');
    seen.add(type);
    return { type, startDate: isoDate(item.startDate, itemPath + '.startDate') };
  }).sort((left, right) => left.type.localeCompare(right.type));
}

function teacherIds(value, path, empty) {
  if (!Array.isArray(value) || (!empty && !value.length) || value.length > 20) {
    fail(path, (empty ? '0~20개' : '1~20개') + '의 직원 ID 배열이어야 합니다');
  }
  const result = value.map((item, index) => id(item, path + '[' + index + ']'));
  if (new Set(result).size !== result.length) fail(path, '중복 ID가 있습니다');
  return result;
}

function identityText(value) {
  return String(value == null ? '' : value).normalize('NFKC').replace(/\s+/g, '').toLocaleLowerCase('ko');
}

function identityPhone(value) {
  return String(value == null ? '' : value).replace(/\D/g, '');
}

export function studentRegistrationIdentityKey(value) {
  const parentPhones = [...new Set([identityPhone(value && value.phoneFather), identityPhone(value && value.phoneMother)].filter(Boolean))].sort();
  return [identityText(value && value.name), identityText(value && value.school), identityText(value && value.grade), parentPhones.join(',')].join('\u0000');
}

function studentRegistrationBaseKey(value) {
  return [identityText(value && value.name), identityText(value && value.school), identityText(value && value.grade)].join('\u0000');
}

function studentParentIdentityKey(value) {
  return [...new Set([identityPhone(value && value.phoneFather), identityPhone(value && value.phoneMother)].filter(Boolean))].sort().join(',');
}

function comparableStudentChangeField(student, key) {
  if (key === 'sessionInitialCycleSize') return Number(student && student.sessionInitialCycleSize) === 12 ? 12 : 4;
  const row = student || {};
  if (key === 'billingMode') return String(row.billingMode || 'monthly') === 'session4' ? 'session4' : 'monthly';
  if (key === 'sessionCycleStartDate') {
    return comparableStudentChangeField(row, 'billingMode') === 'session4' ? String(row.sessionCycleStartDate || '') : '';
  }
  if (key === 'subject' || key === 'subjects') {
    const source = Array.isArray(row.subjects) && row.subjects.length
      ? row.subjects : String(row.subject || '').split(/[·,\/]/);
    return [...new Set(source.map(item => identityText(item)).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ko'));
  }
  if (key === 'subscriptions') {
    return (Array.isArray(row.subscriptions) ? row.subscriptions : [])
      .map(item => ({ type: String(item && item.type || ''), startDate: String(item && item.startDate || '') }))
      .sort((left, right) => left.type.localeCompare(right.type));
  }
  return row[key] == null ? '' : row[key];
}

function changedStudentFields(before, after, fields) {
  return fields.filter(key => JSON.stringify(comparableStudentChangeField(before, key)) !==
    JSON.stringify(comparableStudentChangeField(after, key)));
}

function minimalStudentForDeletion(value) {
  if (!identityText(value && value.name)) return false;
  if ((value.subjects || []).length) return false;
  if (String(value && value.billingMode || 'monthly') !== 'monthly') return false;
  if (Array.isArray(value && value.subscriptions) && value.subscriptions.length) return false;
  return ![
    value.subject, value.phoneSelf, value.phoneFather, value.phoneMother,
    value.registrationDate, value.firstClassDate, value.end, value.reason, value.memo,
    value.sessionCycleStartDate
  ].some(item => String(item || '').trim());
}

const STUDENT_REFERENCE_TABLES = [
  'feedback_requests', 'student_change_events', 'guardian_contacts_by_student', 'acaflow_student_links',
  'parent_feedback_sends', 'book_issues', 'book_order_student_snapshots', 'book_order_active_targets',
  'transport_states', 'makeup_cases', 'session_packs', 'guardian_portal_access', 'guardian_portal_codes',
  'guardian_portal_sessions', 'guardian_portal_responses', 'guardian_ops_notification_consents',
  'guardian_ops_notification_sends', 'transport_notification_sends', 'lesson_assignment_requests',
  'guardian_lesson_publications', 'guardian_requests', 'student_portal_access', 'student_portal_codes',
  'student_portal_sessions', 'student_lesson_self_checks', 'student_lesson_self_check_events',
  'teacher_live_requests', 'tuition_generation_alerts', 'lesson_handoffs'
];

function studentReferenceGuard(app, studentId) {
  const clauses = [
    "EXISTS (SELECT 1 FROM tasks linked_task WHERE linked_task.app=? AND json_extract(linked_task.data,'$.studentId')=? LIMIT 1)",
    "EXISTS (SELECT 1 FROM checks linked_check WHERE linked_check.app=? AND json_extract(linked_check.data,'$.studentId')=? LIMIT 1)",
    'EXISTS (SELECT 1 FROM book_order_fulfillments linked_fulfillment, json_each(linked_fulfillment.student_ids) selected_student ' +
      'WHERE linked_fulfillment.app=? AND CAST(selected_student.value AS TEXT)=? LIMIT 1)',
    "EXISTS (SELECT 1 FROM transport_configs linked_config, json_each(linked_config.data,'$.routes') linked_route, " +
      "json_each(linked_route.value,'$.stops') linked_stop, json_each(linked_stop.value,'$.studentIds') selected_student " +
      'WHERE linked_config.app=? AND CAST(selected_student.value AS TEXT)=? LIMIT 1)',
    'EXISTS (SELECT 1 FROM guardian_announcements linked_announcement, json_each(linked_announcement.target_students) selected_student ' +
      "WHERE linked_announcement.app=? AND CAST(json_extract(selected_student.value,'$.id') AS TEXT)=? LIMIT 1)",
    'EXISTS (SELECT 1 FROM guardian_announcement_events linked_announcement_event, json_each(linked_announcement_event.target_students) selected_student ' +
      "WHERE linked_announcement_event.app=? AND CAST(json_extract(selected_student.value,'$.id') AS TEXT)=? LIMIT 1)"
  ];
  STUDENT_REFERENCE_TABLES.forEach(table => clauses.push(
    'EXISTS (SELECT 1 FROM ' + table + ' linked_row WHERE linked_row.app=? AND linked_row.student_id=? LIMIT 1)'
  ));
  return { sql: clauses.join(' OR '), binds: clauses.flatMap(() => [app, studentId]) };
}

async function studentHasReferences(env, app, studentId) {
  const guard = studentReferenceGuard(app, studentId);
  const row = await env.DB.prepare('SELECT CASE WHEN ' + guard.sql + ' THEN 1 ELSE 0 END linked')
    .bind(...guard.binds).first();
  return Number(row && row.linked || 0) === 1;
}

function rosterStudent(value, index) {
  const path = 'document.roster.students[' + index + ']';
  shape(value,
    ['id', 'name', 'grade', 'subject', 'start', 'end', 'reason'],
    ['memo', 'entryType', 'school', 'phoneSelf', 'phoneFather', 'phoneMother',
      'registrationDate', 'firstClassDate', 'subjects', 'teacher', 'teacherIds',
      'billingMode', 'sessionCycleStartDate', 'sessionBillingSubject', 'sessionInitialCycleSize', 'subscriptions'], path);
  const start = month(value.start, path + '.start', false);
  const end = month(value.end, path + '.end', true);
  if (end && end < start) fail(path + '.end', '시작월보다 빠를 수 없습니다');
  const result = {
    id: id(value.id, path + '.id'),
    name: text(value.name, path + '.name', 40, false),
    grade: text(value.grade, path + '.grade', 20, true),
    subject: text(value.subject, path + '.subject', 200, true),
    start,
    end,
    reason: text(value.reason, path + '.reason', 500, true)
  };
  if (Object.prototype.hasOwnProperty.call(value, 'teacher')) {
    result.teacher = text(value.teacher, path + '.teacher', 200, true);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'teacherIds')) {
    result.teacherIds = teacherIds(value.teacherIds, path + '.teacherIds', true);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'memo')) result.memo = text(value.memo, path + '.memo', 1000, true);
  if (Object.prototype.hasOwnProperty.call(value, 'school')) result.school = text(value.school, path + '.school', 80, true);
  if (Object.prototype.hasOwnProperty.call(value, 'phoneSelf')) result.phoneSelf = phone(value.phoneSelf, path + '.phoneSelf');
  if (Object.prototype.hasOwnProperty.call(value, 'phoneFather')) result.phoneFather = phone(value.phoneFather, path + '.phoneFather');
  if (Object.prototype.hasOwnProperty.call(value, 'phoneMother')) result.phoneMother = phone(value.phoneMother, path + '.phoneMother');
  if (Object.prototype.hasOwnProperty.call(value, 'registrationDate')) {
    result.registrationDate = optionalIsoDate(value.registrationDate, path + '.registrationDate');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'firstClassDate')) {
    result.firstClassDate = optionalIsoDate(value.firstClassDate, path + '.firstClassDate');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'subjects')) {
    result.subjects = subjects(value.subjects, path + '.subjects');
    result.subject = result.subjects.join('·');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'subscriptions')) {
    result.subscriptions = subscriptions(value.subscriptions, path + '.subscriptions');
  }
  if (Object.prototype.hasOwnProperty.call(value, 'entryType')) {
    if (!['existing', 'new'].includes(value.entryType)) fail(path + '.entryType', 'existing 또는 new여야 합니다');
    result.entryType = value.entryType;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'billingMode') ||
      Object.prototype.hasOwnProperty.call(value, 'sessionCycleStartDate')) {
    const billingMode = String(value.billingMode || 'monthly');
    if (!['monthly', 'session4'].includes(billingMode)) {
      fail(path + '.billingMode', 'monthly 또는 session4여야 합니다');
    }
    const cycleStart = optionalIsoDate(value.sessionCycleStartDate || '', path + '.sessionCycleStartDate');
    // 결제 기준일 확정 전에도 회차제로 분류한다. 날짜가 없으면 회차 원장·알림 집계는 대기한다.
    result.billingMode = billingMode;
    result.sessionCycleStartDate = billingMode === 'session4' ? cycleStart : '';
  }
  if (Object.prototype.hasOwnProperty.call(value, 'sessionBillingSubject')) {
    const scope = String(value.sessionBillingSubject || '');
    if (scope && !ROSTER_SUBJECTS.has(scope)) fail(path + '.sessionBillingSubject', '등록된 과목을 선택해 주세요');
    result.sessionBillingSubject = result.billingMode === 'session4' ? scope : '';
  }
  if (Object.prototype.hasOwnProperty.call(value, 'sessionInitialCycleSize')) {
    if (![4, 12].includes(value.sessionInitialCycleSize)) fail(path + '.sessionInitialCycleSize', '4 또는 12를 선택해 주세요');
    result.sessionInitialCycleSize = value.sessionInitialCycleSize;
  }
  return result;
}

function bookStudent(value, index, rosterById) {
  const path = 'document.bookStudents[' + index + ']';
  shape(value,
    ['id', 'studentId', 'name', 'teacher', 'bookId', 'at', 'perWeek', 'goal', 'teacherIds'],
    [], path);
  const studentId = id(value.studentId, path + '.studentId');
  const student = rosterById.get(studentId);
  if (!student) fail(path + '.studentId', 'roster에 없는 학생입니다');
  const name = text(value.name, path + '.name', 40, false);
  if (name !== student.name) fail(path + '.name', 'roster의 학생 이름과 다릅니다');
  const teachers = teacherIds(value.teacherIds, path + '.teacherIds');
  if (!Number.isInteger(value.perWeek) || value.perWeek < 1 || value.perWeek > 14) {
    fail(path + '.perWeek', '1~14 사이의 정수여야 합니다');
  }
  return {
    id: id(value.id, path + '.id'),
    studentId,
    name,
    teacher: text(value.teacher, path + '.teacher', 200, false),
    bookId: id(value.bookId, path + '.bookId'),
    at: text(value.at, path + '.at', 500, true),
    perWeek: value.perWeek,
    goal: text(value.goal, path + '.goal', 1000, true),
    teacherIds: teachers
  };
}

export function validateRosterDocument(value) {
  shape(value, ['roster', 'bookStudents'], [], 'document');
  shape(value.roster, ['updated', 'baseline', 'students'], ['note'], 'document.roster');
  if (!Array.isArray(value.roster.students) || value.roster.students.length > MAX_STUDENTS) {
    fail('document.roster.students', '배열이어야 하며 ' + MAX_STUDENTS + '명을 넘을 수 없습니다');
  }
  if (!Array.isArray(value.bookStudents) || value.bookStudents.length > MAX_BOOK_STUDENTS) {
    fail('document.bookStudents', '배열이어야 하며 ' + MAX_BOOK_STUDENTS + '건을 넘을 수 없습니다');
  }

  const students = value.roster.students.map(rosterStudent);
  const rosterById = new Map();
  students.forEach(student => {
    if (rosterById.has(student.id)) fail('document.roster.students', '중복 id가 있습니다: ' + student.id);
    rosterById.set(student.id, student);
  });

  const bookStudents = value.bookStudents.map((item, index) => bookStudent(item, index, rosterById));
  const allIds = new Set(rosterById.keys());
  bookStudents.forEach(item => {
    if (allIds.has(item.id)) fail('document.bookStudents', '중복 id가 있습니다: ' + item.id);
    allIds.add(item.id);
  });

  const roster = {
    updated: isoDate(value.roster.updated, 'document.roster.updated'),
    baseline: month(value.roster.baseline, 'document.roster.baseline', false),
    students
  };
  if (Object.prototype.hasOwnProperty.call(value.roster, 'note')) {
    roster.note = text(value.roster.note, 'document.roster.note', 2000, true);
  }
  const document = { roster, bookStudents };
  if (new TextEncoder().encode(JSON.stringify(document)).length > MAX_DOCUMENT_BYTES) {
    fail('document', MAX_DOCUMENT_BYTES + '바이트를 넘을 수 없습니다');
  }
  return document;
}

function withoutTeacherIds(item) {
  const result = { ...item };
  delete result.teacherIds;
  return result;
}

function withoutRosterTeacher(item) {
  const result = withoutTeacherIds(item);
  delete result.teacher;
  return result;
}

async function rosterStudentIdsForAuth(env, app, document, auth, activeLessonIds) {
  if (auth.scope === 'all' || auth.operationsRead === true) return new Set(document.roster.students.map(student => String(student.id)));
  const allowed = new Set(activeLessonIds);
  if (auth.scope !== 'own' || !SAFE_ID.test(String(auth.id || ''))) return allowed;
  const transitioned = new Map(document.roster.students.map(student => [String(student.id), rosterTransition(student)])
    .filter(([, transition]) => transition));
  if (!transitioned.size) return allowed;
  const result = await env.DB.prepare(
    "SELECT student_id,event_type,effective_date,audience_staff_ids FROM student_change_events AS event " +
    "WHERE app=? AND event_type IN ('leave','withdrawal') AND json_valid(audience_staff_ids) " +
    'AND EXISTS (SELECT 1 FROM json_each(event.audience_staff_ids) audience WHERE audience.value=?)'
  ).bind(app, String(auth.id)).all();
  for (const row of result.results || []) {
    const studentId = String(row.student_id || '');
    const transition = transitioned.get(studentId);
    if (!transition || transition.operation !== String(row.event_type || '') ||
        transition.effectiveDate !== String(row.effective_date || '')) continue;
    let audience;
    try { audience = JSON.parse(row.audience_staff_ids || '[]'); } catch (error) { continue; }
    if (!Array.isArray(audience) || !audience.includes(String(auth.id))) continue;
    allowed.add(studentId);
  }
  return allowed;
}

async function responseDocument(env, app, document, auth) {
  const lessonStudentIds = await bookOrderStudentIdsForAuth(env, app, document, auth);
  const rosterStudentIds = await rosterStudentIdsForAuth(env, app, document, auth, lessonStudentIds);
  const allowedStudent = item => rosterStudentIds.has(String(item.id));
  const allowedBookStudent = item => auth.scope === 'all' ||
    (lessonStudentIds.has(String(item.studentId)) && Array.isArray(item.teacherIds) && item.teacherIds.includes(auth.id));
  const bookOrderStudents = document.roster.students.filter(student => lessonStudentIds.has(String(student.id)))
    .map(student => ({ id: String(student.id), name: String(student.name || ''),
      school: String(student.school || ''), grade: String(student.grade || '') }))
    .sort((left, right) => left.name.localeCompare(right.name, 'ko') ||
      left.school.localeCompare(right.school, 'ko') || left.grade.localeCompare(right.grade, 'ko') ||
      left.id.localeCompare(right.id));
  return {
    studentSelectionScope: auth.scope === 'all' ? 'all_active' : 'lesson_students',
    roster: {
      ...document.roster,
      students: document.roster.students.filter(allowedStudent).map(withoutRosterTeacher)
    },
    bookStudents: document.bookStudents.filter(allowedBookStudent).map(withoutTeacherIds),
    bookOrderStudents
  };
}

async function lessonStaffIdsForStudent(env, app, studentId, now = Date.now()) {
  if (!SAFE_ID.test(String(studentId || ''))) return [];
  const referenceDate = new Date(Number(now) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const result = await env.DB.prepare(
    "SELECT id,owner,data FROM tasks WHERE app=? AND json_valid(data) " +
    "AND json_extract(data,'$.studentId')=? AND COALESCE(json_extract(data,'$.deleted'),0)=0"
  ).bind(app, String(studentId)).all();
  const staffIds = [];
  for (const row of result.results || []) {
    let task;
    try { task = JSON.parse(row.data || '{}'); } catch (error) { continue; }
    const owner = String(row.owner || '');
    const end = String(task.end || '');
    if (!isRegularLessonTask(task) || !SAFE_ID.test(owner) || String(task.id || '') !== String(row.id || '') ||
        String(task.staffId || '') !== owner || String(task.studentId || '') !== String(studentId) ||
        (end && (!ISO_DATE.test(end) || end < referenceDate))) continue;
    staffIds.push(owner);
  }
  return [...new Set(staffIds)];
}

async function studentIdentityHash(studentId, studentName) {
  const normalized = String(studentName || '').normalize('NFKC').trim();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(studentId) + '\n' + normalized));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function activeBookIssueConflicts(env, app, document) {
  const result = await env.DB.prepare(
    "SELECT assignment_id,student_id,book_id,student_identity_hash,status FROM book_issues " +
    "WHERE app=? AND status IN ('prepared','issued')"
  ).bind(app).all();
  const assignments = new Map(document.bookStudents.map(item => [item.id, item]));
  const students = new Map(document.roster.students.map(item => [item.id, item]));
  const conflicts = [];
  for (const row of result.results || []) {
    const assignment = assignments.get(String(row.assignment_id));
    if (!assignment) {
      conflicts.push({ assignmentId: String(row.assignment_id), status: String(row.status), reason: 'removed' });
      continue;
    }
    const student = students.get(assignment.studentId);
    const hash = student ? await studentIdentityHash(student.id, student.name) : '';
    if (assignment.studentId !== String(row.student_id) || assignment.bookId !== String(row.book_id) ||
        hash !== String(row.student_identity_hash)) {
      conflicts.push({ assignmentId: String(row.assignment_id), status: String(row.status), reason: 'identity_changed' });
    }
  }
  return conflicts;
}

async function activeBookOrderConflicts(env, app, document) {
  const [result, currentRow] = await Promise.all([
    env.DB.prepare(
    'SELECT DISTINCT snapshot.task_id,snapshot.student_id,snapshot.student_identity_hash ' +
    'FROM book_order_student_snapshots snapshot WHERE snapshot.app=? ' +
    'AND NOT EXISTS (SELECT 1 FROM book_order_cancellations cancellation ' +
      'WHERE cancellation.app=snapshot.app AND cancellation.task_id=snapshot.task_id) ' +
    'AND NOT EXISTS (SELECT 1 FROM book_order_item_cancellations item_cancellation ' +
      'WHERE item_cancellation.app=snapshot.app AND item_cancellation.task_id=snapshot.task_id ' +
        'AND item_cancellation.item_index=snapshot.item_index) ' +
    'AND NOT EXISTS (SELECT 1 FROM book_order_fulfillments fulfillment ' +
      'WHERE fulfillment.app=snapshot.app AND fulfillment.task_id=snapshot.task_id ' +
        'AND fulfillment.item_index=snapshot.item_index AND fulfillment.book_id=snapshot.book_id ' +
        "AND fulfillment.status='academy_registered' AND json_valid(fulfillment.student_ids) " +
        'AND (SELECT COUNT(*) FROM book_order_student_snapshots expected ' +
          'WHERE expected.app=snapshot.app AND expected.task_id=snapshot.task_id ' +
            'AND expected.item_index=snapshot.item_index AND expected.book_id=snapshot.book_id) ' +
          '=json_array_length(fulfillment.student_ids) ' +
        'AND NOT EXISTS (SELECT 1 FROM book_order_student_snapshots expected ' +
          'WHERE expected.app=snapshot.app AND expected.task_id=snapshot.task_id ' +
            'AND expected.item_index=snapshot.item_index AND expected.book_id=snapshot.book_id ' +
            'AND NOT EXISTS (SELECT 1 FROM json_each(fulfillment.student_ids) selected ' +
              'WHERE selected.value=expected.student_id)))'
    ).bind(app).all(),
    env.DB.prepare('SELECT data FROM private_rosters WHERE app=? LIMIT 1').bind(app).first()
  ]);
  const students = new Map(document.roster.students.map(item => [item.id, item]));
  let currentStudents = new Map();
  try {
    const current = currentRow && validateRosterDocument(JSON.parse(currentRow.data));
    currentStudents = new Map((current && current.roster.students || []).map(item => [item.id, item]));
  } catch (error) { /* 손상된 현재 명단은 pending identity 변경을 허용하지 않는다 */ }
  const month = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 7);
  const conflicts = [];
  for (const row of result.results || []) {
    const student = students.get(String(row.student_id));
    const active = student && student.start <= month && (!student.end || student.end > month);
    const current = currentStudents.get(String(row.student_id));
    const unchangedEnrollmentWindow = student && current && student.start === current.start && student.end === current.end;
    const hash = student ? await studentIdentityHash(student.id, student.name) : '';
    if ((!active && !unchangedEnrollmentWindow) || hash !== String(row.student_identity_hash || '')) {
      conflicts.push({ taskId: String(row.task_id), studentId: String(row.student_id),
        reason: student ? 'identity_changed_or_inactivated' : 'removed' });
    }
  }
  return conflicts;
}

async function inactiveTeacherIds(env, app, document) {
  const used = new Set();
  document.bookStudents.forEach(item => item.teacherIds.forEach(id => used.add(id)));
  if (!used.size) return [];
  const result = await env.DB.prepare('SELECT id,data FROM staff WHERE app=?').bind(app).all();
  const active = new Set();
  (result.results || []).forEach(row => {
    try {
      const data = JSON.parse(row.data || '{}');
      if (!data.deleted) active.add(String(row.id));
    } catch (error) { /* 손상된 직원 행은 활성 직원으로 인정하지 않는다 */ }
  });
  return Array.from(used).filter(id => !active.has(id));
}

async function boardedStudentConflicts(env, app, document) {
  const result = await env.DB.prepare(
    "SELECT date,student_id FROM transport_states WHERE app=? AND status='boarded'"
  ).bind(app).all();
  const students = new Map(document.roster.students.map(item => [item.id, item]));
  const conflicts = new Set();
  for (const row of result.results || []) {
    const studentId = String(row.student_id || '');
    const student = students.get(studentId);
    const boardingMonth = String(row.date || '').slice(0, 7);
    const activeForBoarding = student && YEAR_MONTH.test(boardingMonth) &&
      student.start <= boardingMonth && (!student.end || student.end > boardingMonth);
    if (!activeForBoarding) conflicts.add(studentId);
  }
  return [...conflicts];
}

export async function handleRoster(env, app, body, origin, auth, json) {
  if (app !== 'task') return json({ ok: false, error: '이 기능은 직원 앱에서만 사용할 수 있습니다' }, 400, origin);
  const action = String(body.action || '');
  if (!['get', 'replace', 'student_get', 'student_create', 'student_update', 'student_delete', 'student_transition',
    'subscription_session_create'].includes(action)) {
    return json({ ok: false, error: '지원하지 않는 원생 명단 작업입니다' }, 400, origin);
  }

  if (action === 'student_get') {
    if (auth.scope !== 'all') return json({ ok: false, error: '원생 기본 정보는 원장만 수정할 수 있습니다' }, 403, origin);
    const studentId = String(body.studentId || '');
    if (!SAFE_ID.test(studentId)) return json({ ok: false, error: '원생을 다시 선택해 주세요' }, 400, origin);
    const row = await env.DB.prepare('SELECT data,updated_at FROM private_rosters WHERE app=? LIMIT 1').bind(app).first();
    if (!row) return json({ ok: false, error: '원생 명단이 아직 준비되지 않았습니다' }, 409, origin);
    let document;
    try { document = validateRosterDocument(JSON.parse(row.data)); }
    catch (error) { return json({ ok: false, error: '저장된 원생 데이터 형식이 올바르지 않습니다' }, 500, origin); }
    const student = document.roster.students.find(item => item.id === studentId);
    if (!student) return json({ ok: false, error: '현재 원생 명단에서 학생을 찾을 수 없습니다' }, 404, origin);
    return json({ ok: true, updatedAt: Number(row.updated_at), student: withoutRosterTeacher(student) }, 200, origin);
  }

  if (action === 'subscription_session_create') {
    if (auth.scope !== 'all') return json({ ok: false, error: '구독 수업은 관리자만 생성할 수 있습니다' }, 403, origin);
    const studentId = String(body.studentId || '');
    const staffId = String(body.staffId || '');
    if (!SAFE_ID.test(studentId) || !SAFE_ID.test(staffId)) {
      return json({ ok: false, error: '학생과 담당 선생님을 다시 선택해 주세요' }, 400, origin);
    }
    const row = await env.DB.prepare('SELECT data FROM private_rosters WHERE app=? LIMIT 1').bind(app).first();
    if (!row) return json({ ok: false, error: '원생 명단이 아직 준비되지 않았습니다' }, 409, origin);
    let document;
    try { document = validateRosterDocument(JSON.parse(row.data)); }
    catch (error) { return json({ ok: false, error: '저장된 원생 데이터 형식이 올바르지 않습니다' }, 500, origin); }
    const student = document.roster.students.find(item => item.id === studentId);
    if (!student || rosterTransition(student)) {
      return json({ ok: false, error: '현재 재원 중인 원생을 선택해 주세요' }, 409, origin);
    }
    const type = String(body.subscriptionType || '');
    if (!subscriptionForStudent(student, type)) {
      return json({ ok: false, error: '학생 정보에 해당 구독과 구독 시작일을 먼저 저장해 주세요' }, 409, origin);
    }
    const staff = await activeStaffRecord(env, app, staffId);
    if (!staff) return json({ ok: false, error: '활성 담당 선생님을 선택해 주세요' }, 409, origin);
    const now = Date.now();
    let task;
    try {
      task = subscriptionSessionTask(student, staff, {
        subscriptionType: type, date: body.date, startTime: body.startTime, endTime: body.endTime,
        requestId: body.requestId, memo: body.memo
      }, now, auth.role === 'manager' ? 'manager' : 'admin');
    } catch (error) {
      return json({ ok: false, error: String(error && error.message || error) }, 400, origin);
    }
    if (task.start < subscriptionForStudent(student, type).startDate) {
      return json({ ok: false, error: '수업 날짜는 구독 시작일 이후여야 합니다' }, 409, origin);
    }
    const existing = await env.DB.prepare('SELECT owner,data FROM tasks WHERE app=? AND id=? LIMIT 1')
      .bind(app, task.id).first();
    if (existing) {
      let stored;
      try { stored = JSON.parse(existing.data || '{}'); } catch (error) { stored = null; }
      if (stored && String(existing.owner || '') === staff.id && stored.lessonInstanceType === 'subscription' &&
          stored.studentId === student.id && stored.subscriptionType === type) {
        return json({ ok: true, task: stored, idempotent: true }, 200, origin);
      }
      return json({ ok: false, error: '같은 생성 요청 ID가 이미 사용되었습니다. 화면을 다시 열어 주세요' }, 409, origin);
    }
    const scheduleRevision = await readStudentScheduleRevisionSnapshot(env, app, [student.id]);
    try { await assertStudentLessonScheduleAvailable(env, app, task); }
    catch (error) {
      const payload = studentScheduleConflictPayload(error);
      if (payload) return json(payload, 409, origin);
      throw error;
    }
    const statements = await studentScheduleRevisionCasStatements(env, app, scheduleRevision, {
      operation: 'subscription_session_create', source: [task.id, student.id, staff.id, task.start].join('\n'), updatedAt: now
    });
    statements.push(env.DB.prepare('INSERT INTO tasks(app,id,owner,data,updated_at,srv_at) VALUES(?,?,?,?,?,?)')
      .bind(app, task.id, staff.id, JSON.stringify(task), now, now));
    statements.push(await taskWriteCasGuardStatement(env, app, 'subscription_session_task',
      [task.id, student.id, staff.id, now].join('\n'), now));
    try { await env.DB.batch(statements); }
    catch (error) {
      if (isTaskWriteCasConflict(error)) return json({ ok: false, code: 'SUBSCRIPTION_SESSION_CONFLICT',
        error: '다른 기기에서 수업 일정이 변경되었습니다. 새로고침 후 다시 생성해 주세요' }, 409, origin);
      const payload = studentScheduleConflictPayload(error);
      if (payload) return json(payload, 409, origin);
      throw error;
    }
    return json({ ok: true, task }, 200, origin);
  }

  if (action === 'student_delete') {
    if (auth.scope !== 'all') return json({ ok: false, error: '원생 완전 삭제는 관리자만 처리할 수 있습니다' }, 403, origin);
    const expectedUpdatedAt = Number(body.expectedUpdatedAt);
    const studentId = String(body.studentId || '');
    if (!Number.isInteger(expectedUpdatedAt) || expectedUpdatedAt < 1 || !SAFE_ID.test(studentId)) {
      return json({ ok: false, error: '원생 명단을 새로고침한 뒤 삭제할 학생을 다시 선택해 주세요' }, 400, origin);
    }
    const row = await env.DB.prepare('SELECT data,updated_at FROM private_rosters WHERE app=? LIMIT 1').bind(app).first();
    if (!row) return json({ ok: false, error: '원생 명단이 아직 준비되지 않았습니다' }, 409, origin);
    if (Number(row.updated_at) !== expectedUpdatedAt) {
      return json({ ok: false, code: 'ROSTER_REVISION_CONFLICT', error: '원생 명단이 다른 기기에서 변경되었습니다. 새로고침 후 다시 처리해 주세요' }, 409, origin);
    }
    let document;
    try { document = validateRosterDocument(JSON.parse(row.data)); }
    catch (error) { return json({ ok: false, error: '저장된 원생 데이터 형식이 올바르지 않습니다' }, 500, origin); }
    const index = document.roster.students.findIndex(student => student.id === studentId);
    if (index < 0) return json({ ok: false, error: '삭제할 원생을 현재 명단에서 찾을 수 없습니다' }, 404, origin);
    const student = document.roster.students[index];
    if (!minimalStudentForDeletion(student)) {
      return json({ ok: false, code: 'STUDENT_DELETE_NOT_MINIMAL',
        error: '이름과 선택 입력한 학교·학년 외 정보가 있는 원생은 완전 삭제할 수 없습니다. 퇴원 처리를 사용해 주세요' }, 409, origin);
    }
    if (document.bookStudents.some(item => String(item.studentId) === studentId) ||
        await studentHasReferences(env, app, studentId)) {
      return json({ ok: false, code: 'STUDENT_DELETE_LINKED',
        error: '수업이나 운영 기록에 연결된 원생은 완전 삭제할 수 없습니다. 퇴원 처리를 사용해 주세요' }, 409, origin);
    }
    document.roster.students.splice(index, 1);
    document.roster.updated = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    try { document = validateRosterDocument(document); }
    catch (error) { return json({ ok: false, error: String(error && error.message || error) }, 400, origin); }
    const updatedAt = Math.max(Date.now(), expectedUpdatedAt + 1); // 같은 밀리초 수정도 CAS 버전이 바뀌게
    const guard = studentReferenceGuard(app, studentId);
    let changed;
    try {
      changed = await env.DB.prepare('UPDATE private_rosters SET data=?,updated_at=? WHERE app=? AND updated_at=? AND NOT (' + guard.sql + ')')
        .bind(JSON.stringify(document), updatedAt, app, expectedUpdatedAt, ...guard.binds).run();
    } catch (error) {
      if (isBoardingLockError(error) || isActiveBookOrderConflictError(error)) {
        return json({ ok: false, code: 'STUDENT_DELETE_LINKED', error: '운영 기록에 연결된 원생은 완전 삭제할 수 없습니다' }, 409, origin);
      }
      throw error;
    }
    if (Number(changed.meta && changed.meta.changes || 0) !== 1) {
      if (await studentHasReferences(env, app, studentId)) {
        return json({ ok: false, code: 'STUDENT_DELETE_LINKED', error: '삭제 처리 중 운영 기록 연결이 확인되어 중단했습니다' }, 409, origin);
      }
      return json({ ok: false, code: 'ROSTER_REVISION_CONFLICT', error: '원생 명단이 다른 기기에서 변경되었습니다. 새로고침 후 다시 처리해 주세요' }, 409, origin);
    }
    return json({ ok: true, updatedAt, deletedStudentId: studentId }, 200, origin);
  }

  if (action === 'student_transition') {
    if (auth.scope !== 'all') return json({ ok: false, error: '휴원·퇴원·복귀는 관리자만 직접 처리할 수 있습니다' }, 403, origin);
    const expectedUpdatedAt = Number(body.expectedUpdatedAt);
    const studentId = String(body.studentId || '');
    const operation = String(body.operation || '');
    if (!Number.isInteger(expectedUpdatedAt) || expectedUpdatedAt < 1 || !SAFE_ID.test(studentId)) {
      return json({ ok: false, error: '원생 명단을 새로고침한 뒤 다시 처리해 주세요' }, 400, origin);
    }
    if (!['leave', 'withdrawal', 'return'].includes(operation)) {
      return json({ ok: false, error: '휴원·퇴원·복귀 중 처리할 상태를 선택해 주세요' }, 400, origin);
    }
    let effectiveDate;
    try { effectiveDate = isoDate(body.effectiveDate, 'effectiveDate'); }
    catch (error) { return json({ ok: false, error: String(error && error.message || error) }, 400, origin); }
    const row = await env.DB.prepare('SELECT data,updated_at FROM private_rosters WHERE app=? LIMIT 1').bind(app).first();
    if (!row) return json({ ok: false, error: '원생 명단이 아직 준비되지 않았습니다' }, 409, origin);
    if (Number(row.updated_at) !== expectedUpdatedAt) {
      return json({ ok: false, code: 'ROSTER_REVISION_CONFLICT', error: '원생 명단이 다른 기기에서 변경되었습니다. 새로고침 후 다시 처리해 주세요' }, 409, origin);
    }
    let document;
    try { document = validateRosterDocument(JSON.parse(row.data)); }
    catch (error) { return json({ ok: false, error: '저장된 원생 데이터 형식이 올바르지 않습니다' }, 500, origin); }
    const student = document.roster.students.find(item => item.id === studentId);
    if (!student) return json({ ok: false, error: '현재 원생 명단에서 학생을 찾을 수 없습니다' }, 404, origin);
    const currentTransition = rosterTransition(student);
    const now = Date.now();
    const actorRole = auth.role === 'manager' ? 'manager' : 'admin';
    const audienceStaffIds = operation === 'leave' || operation === 'withdrawal'
      ? [] : await lessonStaffIdsForStudent(env, app, studentId, now);
    const scheduleRevision = await readStudentScheduleRevisionSnapshot(env, app, [studentId]);
    const statements = await studentScheduleRevisionCasStatements(env, app, scheduleRevision, {
      operation: 'roster_transition_schedule',
      source: [studentId, operation, expectedUpdatedAt, effectiveDate].join('\n'),
      updatedAt: now
    });
    const requiredIndexes = [];
    let responseTask = null;
    let eventType = operation;
    let changedFields;
    let details;

    if (operation === 'leave' || operation === 'withdrawal') {
      if (currentTransition) return json({ ok: false, error: '이미 휴원 또는 퇴원 처리된 학생입니다' }, 409, origin);
      let note;
      try { note = text(String(body.note || ''), 'note', 430, true); }
      catch (error) { return json({ ok: false, error: String(error && error.message || error) }, 400, origin); }
      const label = operation === 'leave' ? '휴원' : '퇴원';
      student.end = nextMonthForDate(effectiveDate);
      student.reason = label + ' ' + effectiveDate + (note ? ' · ' + note : '');
      changedFields = ['end', 'reason', 'deleted'];
      details = { effectiveDate, label, note, direct: true };
      const lessons = await env.DB.prepare(
        "SELECT id,owner,data,updated_at FROM tasks WHERE app=? AND json_valid(data) " +
        "AND json_extract(data,'$.studentId')=? AND COALESCE(json_extract(data,'$.deleted'),0)=0"
      ).bind(app, studentId).all();
      for (const lessonRow of lessons.results || []) {
        let lesson;
        try { lesson = JSON.parse(lessonRow.data || '{}'); } catch (error) { continue; }
        const lessonEnd = String(lesson && lesson.end || '');
        if ((!isRegularLessonTask(lesson) && String(lesson.lessonInstanceType || '') !== 'subscription') ||
            String(lesson.id || '') !== String(lessonRow.id || '') ||
            String(lesson.staffId || '') !== String(lessonRow.owner || '') ||
            String(lesson.studentId || '') !== studentId ||
            (lessonEnd && (!ISO_DATE.test(lessonEnd) || lessonEnd < effectiveDate))) continue;
        const taskUpdatedAt = Math.max(now, Number(lessonRow.updated_at || 0) + 1);
        lesson.end = effectiveDate;
        lesson.deleted = true;
        lesson.updatedAt = taskUpdatedAt;
        lesson.lastEditBy = actorRole;
        requiredIndexes.push(statements.length);
        statements.push(env.DB.prepare(
          'UPDATE tasks SET data=?,updated_at=?,srv_at=? WHERE app=? AND id=? AND owner=? AND updated_at=?'
        ).bind(JSON.stringify(lesson), taskUpdatedAt, taskUpdatedAt, app, lessonRow.id,
          lessonRow.owner, lessonRow.updated_at));
        statements.push(await taskWriteCasGuardStatement(env, app, 'roster_transition_lesson',
          [studentId, operation, lessonRow.id, lessonRow.owner, lessonRow.updated_at, taskUpdatedAt].join('\n'),
          taskUpdatedAt));
        audienceStaffIds.push(String(lessonRow.owner || ''));
      }
      let makeupCleanup;
      try {
        makeupCleanup = await prepareMakeupLifecycleCleanup(env, app, {
          studentId, lifecycleAction: operation, actorId: studentChangeActorKey(auth), actorRole, now
        });
      } catch (error) {
        if (isMakeupLifecycleConflict(error)) {
          return json({ ok: false, code: 'MAKEUP_LIFECYCLE_CONFLICT',
            error: String(error.message || error) }, 409, origin);
        }
        throw error;
      }
      const makeupOffset = statements.length;
      statements.push(...makeupCleanup.statements);
      requiredIndexes.push(...makeupCleanup.requiredIndexes.map(index => makeupOffset + index));
    } else {
      if (!currentTransition) return json({ ok: false, error: '휴원생 또는 퇴원생만 복귀 처리할 수 있습니다' }, 409, origin);
      const staffId = String(body.staffId || '');
      const staff = await activeStaffRecord(env, app, staffId);
      if (!staff) return json({ ok: false, error: '복귀 수업을 담당할 재직 선생님을 선택해 주세요' }, 400, origin);
      let selectedSubjects;
      try { selectedSubjects = subjects(body.subjects, 'subjects'); }
      catch (error) { return json({ ok: false, error: String(error && error.message || error) }, 400, origin); }
      if (selectedSubjects.length !== 1) return json({ ok: false, error: '복귀 수업 과목을 정확히 한 개 선택해 주세요' }, 400, origin);
      if (!String(student.grade || '').trim()) return json({ ok: false, error: '복귀 전에 원생 기본 정보에서 학년을 입력해 주세요' }, 409, origin);
      const activeLessonRows = await env.DB.prepare(
        "SELECT id,owner,data FROM tasks WHERE app=? AND json_valid(data) AND json_extract(data,'$.studentId')=? " +
        "AND COALESCE(json_extract(data,'$.deleted'),0)=0"
      ).bind(app, studentId).all();
      const activeLesson = (activeLessonRows.results || []).some(item => {
        let data;
        try { data = JSON.parse(item.data || '{}'); } catch (error) { return false; }
        return isRegularLessonTask(data) && String(data.id || '') === String(item.id || '') &&
          String(data.staffId || '') === String(item.owner || '') && String(data.studentId || '') === studentId;
      });
      if (activeLesson) return json({ ok: false, error: '이미 활성 수업이 있습니다. 수업 정보를 확인한 뒤 다시 처리해 주세요' }, 409, origin);
      let lesson;
      try {
        lesson = await buildLessonTask({
          studentId: student.id, studentName: student.name, grade: student.grade,
          subject: selectedSubjects.join('·'), className: '', lessonRole: selectedSubjects.join('·'),
          lessonHours: body.lessonHours,
          scheduleText: '', scheduleSlots: body.scheduleSlots, start: effectiveDate,
          materials: '없음', onlineProgram: '없음', homework: '없음', studentTraits: '없음',
          goal: '없음', parentRequest: '없음', adminRequest: '없음', scheduleReviewReason: ''
        }, staff.id, actorRole, now);
      } catch (error) {
        return json({ ok: false, error: String(error && error.message || error) }, Number(error && error.status) || 400, origin);
      }
      try { await assertStudentLessonScheduleAvailable(env, app, lesson); }
      catch (error) {
        const payload = studentScheduleConflictPayload(error);
        if (payload) return json(payload, 409, origin);
        throw error;
      }
      const oldTask = await env.DB.prepare('SELECT owner,data,updated_at FROM tasks WHERE app=? AND id=? LIMIT 1')
        .bind(app, lesson.id).first();
      if (oldTask) {
        let oldData;
        try { oldData = JSON.parse(oldTask.data || '{}'); } catch (error) { oldData = null; }
        if (!oldData || !oldData.deleted || !isRegularLessonTask(oldData) ||
            String(oldData.id || '') !== lesson.id || String(oldData.studentId || '') !== studentId) {
          return json({ ok: false, error: '같은 복귀 수업 ID의 기존 정보를 확인할 수 없습니다' }, 409, origin);
        }
        lesson.createdAt = Number(oldData.createdAt) || now;
        lesson.updatedAt = Math.max(now, Number(oldTask.updated_at || 0) + 1);
        requiredIndexes.push(statements.length);
        statements.push(env.DB.prepare(
          'UPDATE tasks SET owner=?,data=?,updated_at=?,srv_at=? WHERE app=? AND id=? AND owner=? AND updated_at=?'
        ).bind(staff.id, JSON.stringify(lesson), lesson.updatedAt, lesson.updatedAt, app, lesson.id,
          oldTask.owner, oldTask.updated_at));
        statements.push(await taskWriteCasGuardStatement(env, app, 'roster_return_lesson',
          [studentId, lesson.id, oldTask.owner, staff.id, oldTask.updated_at, lesson.updatedAt].join('\n'),
          lesson.updatedAt));
      } else {
        requiredIndexes.push(statements.length);
        statements.push(env.DB.prepare(
          'INSERT INTO tasks(app,id,owner,data,updated_at,srv_at) VALUES(?,?,?,?,?,?)'
        ).bind(app, lesson.id, staff.id, JSON.stringify(lesson), lesson.updatedAt, lesson.updatedAt));
      }
      student.end = '';
      student.reason = '';
      student.subjects = selectedSubjects;
      student.subject = selectedSubjects.join('·');
      audienceStaffIds.push(staff.id);
      eventType = 'student_information';
      changedFields = ['end', 'reason', 'subject', 'subjects', 'staffId', 'lessonHours', 'scheduleSlots'];
      details = {
        operation: 'return', effectiveDate, label: '복귀', afterStaffName: staff.name,
        subjects: selectedSubjects, lessonHours: lesson.lessonHours, scheduleText: lesson.scheduleText, direct: true,
        beforeStatus: currentTransition.operation
      };
      responseTask = lesson;
    }

    document.roster.updated = new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    try { document = validateRosterDocument(document); }
    catch (error) { return json({ ok: false, error: String(error && error.message || error) }, 409, origin); }
    const inactiveIds = await inactiveTeacherIds(env, app, document);
    if (inactiveIds.length) return json({ ok: false, error: '재직 중인 담당 선생님만 선택해 주세요' }, 400, origin);
    const boardedConflicts = await boardedStudentConflicts(env, app, document);
    if (boardedConflicts.length) return json({ ok: false, code: 'BOARDING_LOCK', error: '탑승 후 미하차 상태인 학생은 지금 변경할 수 없습니다' }, 409, origin);
    const issueConflicts = await activeBookIssueConflicts(env, app, document);
    if (issueConflicts.length) return json({ ok: false, code: 'ACTIVE_BOOK_ISSUE_CONFLICT', error: '출고 진행 중인 교재가 있어 지금 변경할 수 없습니다' }, 409, origin);
    const orderConflicts = await activeBookOrderConflicts(env, app, document);
    if (orderConflicts.length) return json({ ok: false, code: 'ACTIVE_BOOK_ORDER_CONFLICT', error: '미완료 교재 주문이 있어 지금 변경할 수 없습니다' }, 409, origin);
    const rosterUpdatedAt = Math.max(now, Number(row.updated_at || 0) + 1);
    requiredIndexes.push(statements.length);
    statements.push(env.DB.prepare(
      'UPDATE private_rosters SET data=?,updated_at=? WHERE app=? AND updated_at=?'
    ).bind(JSON.stringify(document), rosterUpdatedAt, app, row.updated_at));
    statements.push(await taskWriteCasGuardStatement(env, app, 'roster_transition_document',
      [studentId, operation, row.updated_at, rosterUpdatedAt].join('\n'), rosterUpdatedAt));
    const eventId = await studentChangeEventId('roster-transition\n' + studentId + '\n' + operation + '\n' + expectedUpdatedAt + '\n' + rosterUpdatedAt);
    statements.push(studentChangeEventStatement(env, app, {
      eventId, studentId, taskId: responseTask && responseTask.id || null, eventType, changedFields, details,
      audienceStaffIds, effectiveDate, requiresAck: true, changedAt: rosterUpdatedAt,
      changedBy: studentChangeActorKey(auth)
    }));
    let applied;
    try { applied = await env.DB.batch(statements); }
    catch (error) {
      if (isBoardingLockError(error)) return json({ ok: false, code: 'BOARDING_LOCK', error: '탑승 후 미하차 상태인 학생은 지금 변경할 수 없습니다' }, 409, origin);
      if (isActiveBookOrderConflictError(error)) return json({ ok: false, code: 'ACTIVE_BOOK_ORDER_CONFLICT', error: '미완료 교재 주문이 있어 지금 변경할 수 없습니다' }, 409, origin);
      if (isTaskWriteCasConflict(error)) return json({ ok: false, code: 'ROSTER_REVISION_CONFLICT',
        error: '다른 변경이 먼저 저장되었습니다. 새로고침 후 다시 처리해 주세요' }, 409, origin);
      const payload = studentScheduleConflictPayload(error);
      if (payload) return json(payload, 409, origin);
      throw error;
    }
    if (!requiredIndexes.every(index => Number(applied[index] && applied[index].meta && applied[index].meta.changes || 0) === 1)) {
      return json({ ok: false, code: 'ROSTER_REVISION_CONFLICT', error: '다른 변경이 먼저 저장되었습니다. 새로고침 후 다시 처리해 주세요' }, 409, origin);
    }
    return json({ ok: true, updatedAt: rosterUpdatedAt, student: withoutRosterTeacher(student), task: responseTask }, 200, origin);
  }

  if (action === 'student_create' || action === 'student_update') {
    if (auth.scope !== 'all') return json({ ok: false, error: '원생 기본 정보는 원장만 수정할 수 있습니다' }, 403, origin);
    const expectedUpdatedAt = Number(body.expectedUpdatedAt);
    if (!Number.isInteger(expectedUpdatedAt) || expectedUpdatedAt < 1) {
      return json({ ok: false, error: '원생 명단을 새로고침한 뒤 다시 저장해 주세요' }, 400, origin);
    }
    const row = await env.DB.prepare('SELECT data,updated_at FROM private_rosters WHERE app=? LIMIT 1').bind(app).first();
    if (!row) return json({ ok: false, error: '원생 명단이 아직 준비되지 않았습니다' }, 409, origin);
    if (Number(row.updated_at) !== expectedUpdatedAt) {
      return json({ ok: false, code: 'ROSTER_REVISION_CONFLICT', error: '원생 명단이 다른 기기에서 변경되었습니다. 새로고침 후 다시 저장해 주세요' }, 409, origin);
    }
    let document;
    try { document = validateRosterDocument(JSON.parse(row.data)); }
    catch (error) { return json({ ok: false, error: '저장된 원생 데이터 형식이 올바르지 않습니다' }, 500, origin); }
    let nextStudent;
    try {
      let input = action === 'student_create'
        ? { ...record(body.student, 'document.roster.students[0]'),
          id: allocateNewStudentId(new Set(document.roster.students.map(item => item.id))) }
        : record(body.student, 'document.roster.students[0]');
      if (action === 'student_create' && (typeof input.name !== 'string' || !identityText(input.name))) {
        return json({ ok: false, code: 'STUDENT_REQUIRED_FIELDS', error: '이름을 입력해 주세요' }, 400, origin);
      }
      if (action === 'student_create' && !Object.prototype.hasOwnProperty.call(input, 'billingMode')) {
        input = { ...input, billingMode: 'monthly', sessionCycleStartDate: '' };
      }
      if (action === 'student_update') {
        const inputId = id(input.id, 'document.roster.students[0].id');
        const storedStudent = document.roster.students.find(item => item.id === inputId);
        if (storedStudent) {
          input = { ...input };
          for (const key of ['billingMode', 'sessionCycleStartDate', 'sessionBillingSubject', 'sessionInitialCycleSize', 'subscriptions']) {
            if (!Object.prototype.hasOwnProperty.call(input, key) && Object.prototype.hasOwnProperty.call(storedStudent, key)) {
              input[key] = storedStudent[key];
            }
          }
        }
      }
      nextStudent = rosterStudent(input, 0);
      // 개별 학생 저장에서는 대표/메인 담당을 만들지 않는다. 기존 전체 문서의 필드는
      // replace 호환용으로만 읽으며, 실제 담당은 수업 task별 staffId에서 파생한다.
      delete nextStudent.teacher;
      delete nextStudent.teacherIds;
    } catch (error) {
      const message = String(error && error.message || error);
      if (message === 'STUDENT_ID_GENERATION_FAILED') {
        return json({ ok: false, code: message, error: '새 원생 ID를 발급하지 못했습니다. 잠시 후 다시 시도해 주세요' }, 503, origin);
      }
      return json({ ok: false, error: message }, 400, origin);
    }
    const index = document.roster.students.findIndex(item => item.id === nextStudent.id);
    const previousStudent = index >= 0 ? { ...document.roster.students[index] } : null;
    const nextIdentityKey = studentRegistrationIdentityKey(nextStudent);
    const sameBase = document.roster.students.filter(item => item.id !== nextStudent.id &&
      studentRegistrationBaseKey(item) === studentRegistrationBaseKey(nextStudent));
    const nextParentIdentity = studentParentIdentityKey(nextStudent);
    const same = sameBase.find(item => studentRegistrationIdentityKey(item) === nextIdentityKey);
    const ambiguous = sameBase.length && (!nextParentIdentity || sameBase.some(item => !studentParentIdentityKey(item)));
    if (same || ambiguous) return json({ ok: false, code: 'STUDENT_ALREADY_EXISTS',
      error: '같은 이름·학교·학년의 원생이 이미 있거나 보호자 연락처 없이 구분할 수 없습니다. 기존 원생을 선택해 주세요',
      studentId: same ? same.id : undefined }, 409, origin);
    if (action === 'student_create') {
      if (index >= 0) return json({ ok: false, code: 'STUDENT_ID_EXISTS', error: '이미 등록된 원생 ID입니다. 명단을 새로고침해 주세요' }, 409, origin);
      document.roster.students.push(nextStudent);
    } else {
      if (index < 0) return json({ ok: false, error: '수정할 원생을 현재 명단에서 찾을 수 없습니다' }, 404, origin);
      const oldName = document.roster.students[index].name;
      document.roster.students[index] = nextStudent;
      if (oldName !== nextStudent.name) {
        document.bookStudents.forEach(item => { if (item.studentId === nextStudent.id) item.name = nextStudent.name; });
      }
    }
    document.roster.updated = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    try { document = validateRosterDocument(document); }
    catch (error) { return json({ ok: false, error: String(error && error.message || error) }, 400, origin); }
    const inactiveIds = await inactiveTeacherIds(env, app, document);
    if (inactiveIds.length) return json({ ok: false, error: '재직 중인 담당 선생님만 선택해 주세요' }, 400, origin);
    const boardedConflicts = await boardedStudentConflicts(env, app, document);
    if (boardedConflicts.length) return json({ ok: false, code: 'BOARDING_LOCK', error: '탑승 후 미하차 상태인 학생 정보는 지금 변경할 수 없습니다' }, 409, origin);
    const issueConflicts = await activeBookIssueConflicts(env, app, document);
    if (issueConflicts.length) return json({ ok: false, code: 'ACTIVE_BOOK_ISSUE_CONFLICT', error: '출고 진행 중인 교재가 있어 이름 또는 배정 정보를 지금 변경할 수 없습니다' }, 409, origin);
    const orderConflicts = await activeBookOrderConflicts(env, app, document);
    if (orderConflicts.length) return json({ ok: false, code: 'ACTIVE_BOOK_ORDER_CONFLICT',
      error: '미완료 교재 주문이 있어 학생 이름이나 재원 상태를 지금 변경할 수 없습니다' }, 409, origin);
    const updatedAt = Math.max(Date.now(), expectedUpdatedAt + 1); // 같은 밀리초 수정도 CAS 버전이 바뀌게
    let changed;
    try {
      const rosterWrite = env.DB.prepare('UPDATE private_rosters SET data=?,updated_at=? WHERE app=? AND updated_at=?')
        .bind(JSON.stringify(document), updatedAt, app, expectedUpdatedAt);
      if (previousStudent && previousStudent.name !== nextStudent.name) {
        const statements = [rosterWrite, await taskWriteCasGuardStatement(env, app, 'student_rename_roster',
          nextStudent.id + ':' + expectedUpdatedAt + ':' + updatedAt, updatedAt)];
        const lessons = await env.DB.prepare("SELECT id,owner,data,updated_at FROM tasks WHERE app=? AND json_extract(data,'$.studentId')=?")
          .bind(app, nextStudent.id).all();
        for (const lessonRow of lessons.results || []) {
          const taskAt = Math.max(updatedAt, Number(lessonRow.updated_at) + 1);
          const task = renamedLessonTask(JSON.parse(lessonRow.data), nextStudent.id,
            previousStudent.name, nextStudent.name, taskAt);
          if (!task) continue;
          statements.push(env.DB.prepare('UPDATE tasks SET data=?,updated_at=?,srv_at=? WHERE app=? AND id=? AND owner=? AND updated_at=?')
            .bind(JSON.stringify(task), taskAt, taskAt, app, lessonRow.id, lessonRow.owner, lessonRow.updated_at));
          statements.push(await taskWriteCasGuardStatement(env, app, 'student_rename_task',
            lessonRow.id + ':' + lessonRow.updated_at + ':' + taskAt, taskAt));
        }
        changed = (await env.DB.batch(statements))[0];
      } else changed = await rosterWrite.run();
    } catch (error) {
      if (isTaskWriteCasConflict(error)) return json({ ok: false, code: 'ROSTER_REVISION_CONFLICT',
        error: '학생 또는 수업 정보가 변경되었습니다. 새로고침 후 다시 저장해 주세요' }, 409, origin);
      if (isActiveBookOrderConflictError(error)) {
        return json({ ok: false, code: 'ACTIVE_BOOK_ORDER_CONFLICT',
          error: '미완료 교재 주문이 있어 학생 이름이나 재원 상태를 지금 변경할 수 없습니다' }, 409, origin);
      }
      throw error;
    }
    if (Number(changed.meta && changed.meta.changes || 0) !== 1) {
      return json({ ok: false, code: 'ROSTER_REVISION_CONFLICT', error: '원생 명단이 다른 기기에서 변경되었습니다. 새로고침 후 다시 저장해 주세요' }, 409, origin);
    }
    if (action === 'student_update' && previousStudent) {
      const fields = ['name', 'school', 'grade', 'phoneSelf', 'phoneFather', 'phoneMother',
        'registrationDate', 'firstClassDate', 'subject', 'subjects', 'start', 'end', 'reason', 'memo',
        'billingMode', 'sessionCycleStartDate', 'sessionBillingSubject', 'sessionInitialCycleSize', 'subscriptions'];
      const changedFields = changedStudentFields(previousStudent, nextStudent, fields);
      if (changedFields.length) {
        const eventId = await studentChangeEventId('roster\n' + nextStudent.id + '\n' + expectedUpdatedAt + '\n' + updatedAt);
        const audienceStaffIds = await lessonStaffIdsForStudent(env, app, nextStudent.id, updatedAt);
        await studentChangeEventStatement(env, app, {
          eventId, studentId: nextStudent.id, eventType: 'student_information', changedFields,
          details: {
            before: Object.fromEntries(changedFields.map(key => [key, previousStudent[key] == null ? '' : previousStudent[key]])),
            after: Object.fromEntries(changedFields.map(key => [key, nextStudent[key] == null ? '' : nextStudent[key]]))
          },
          audienceStaffIds, requiresAck: true, changedAt: updatedAt,
          changedBy: studentChangeActorKey(auth)
        }).run();
      }
    }
    return json({ ok: true, updatedAt, student: withoutRosterTeacher(nextStudent) }, 200, origin);
  }

  if (action === 'replace') {
    if (auth.scope !== 'all') return json({ ok: false, error: '원생 데이터는 원장만 교체할 수 있습니다' }, 403, origin);
    // 0은 아직 명부가 없는 최초 가져오기에서만 유효하다.
    const expectedUpdatedAt = body.expectedUpdatedAt;
    if (!Number.isSafeInteger(expectedUpdatedAt) || expectedUpdatedAt < 0) {
      return json({ ok: false, code: 'ROSTER_REVISION_REQUIRED',
        error: '명부 버전이 필요합니다. 최신 가져오기 도구로 다시 조회해 주세요' }, 400, origin);
    }
    let document;
    try { document = validateRosterDocument(body.document); }
    catch (error) { return json({ ok: false, error: String(error && error.message || error) }, 400, origin); }
    const inactiveIds = await inactiveTeacherIds(env, app, document);
    if (inactiveIds.length) {
      return json({ ok: false, error: 'teacherIds에는 활성 직원 ID만 사용할 수 있습니다: ' + inactiveIds.join(', ') }, 400, origin);
    }
    const boardedConflicts = await boardedStudentConflicts(env, app, document);
    if (boardedConflicts.length) {
      return json({
        ok: false,
        code: 'BOARDING_LOCK',
        error: '탑승 후 미하차 상태인 학생은 명단에서 제거하거나 해당 운행월에 비활성화할 수 없습니다. 차량 화면에서 하차·인계 또는 사유 있는 상태 초기화를 먼저 완료해 주세요'
      }, 409, origin);
    }
    const issueConflicts = await activeBookIssueConflicts(env, app, document);
    if (issueConflicts.length) {
      return json({
        ok: false,
        code: 'ACTIVE_BOOK_ISSUE_CONFLICT',
        error: '출고 진행 중인 교재 배정은 삭제하거나 학생·교재 정체성을 바꿀 수 없습니다',
        conflicts: issueConflicts
      }, 409, origin);
    }
    const orderConflicts = await activeBookOrderConflicts(env, app, document);
    if (orderConflicts.length) {
      return json({ ok: false, code: 'ACTIVE_BOOK_ORDER_CONFLICT',
        error: '미완료 교재 주문의 학생은 명단에서 삭제·비활성화하거나 이름을 바꿀 수 없습니다',
        conflicts: orderConflicts
      }, 409, origin);
    }
    const updatedAt = Math.max(Date.now(), expectedUpdatedAt + 1);
    const data = JSON.stringify(document);
    try {
      const result = expectedUpdatedAt === 0
        ? await env.DB.prepare('INSERT INTO private_rosters (app,data,updated_at) VALUES (?,?,?) ON CONFLICT(app) DO NOTHING')
          .bind(app, data, updatedAt).run()
        : await env.DB.prepare('UPDATE private_rosters SET data=?,updated_at=? WHERE app=? AND updated_at=?')
          .bind(data, updatedAt, app, expectedUpdatedAt).run();
      if (Number(result.meta && result.meta.changes || 0) !== 1) {
        return json({ ok: false, code: 'ROSTER_REVISION_CONFLICT',
          error: '원생 명단이 변경되었습니다. 최신 명단을 확인한 후 다시 가져와 주세요' }, 409, origin);
      }
    } catch (error) {
      if (isBoardingLockError(error)) {
        return json({
          ok: false,
          code: 'BOARDING_LOCK',
          error: '탑승 후 미하차 상태인 학생은 명단에서 제거하거나 해당 운행월에 비활성화할 수 없습니다. 차량 화면에서 하차·인계 또는 사유 있는 상태 초기화를 먼저 완료해 주세요'
        }, 409, origin);
      }
      if (isActiveBookOrderConflictError(error)) {
        return json({ ok: false, code: 'ACTIVE_BOOK_ORDER_CONFLICT',
          error: '미완료 교재 주문의 학생은 명단에서 삭제·비활성화하거나 이름을 바꿀 수 없습니다' }, 409, origin);
      }
      throw error;
    }
    return json({
      ok: true,
      updatedAt,
      rosterCount: document.roster.students.length,
      bookStudentCount: document.bookStudents.length
    }, 200, origin);
  }

  const row = await env.DB.prepare('SELECT data,updated_at FROM private_rosters WHERE app=? LIMIT 1').bind(app).first();
  if (!row) return json({ ok: false, error: '원생 데이터가 아직 등록되지 않았습니다' }, 404, origin);
  let document;
  try { document = validateRosterDocument(JSON.parse(row.data)); }
  catch (error) { return json({ ok: false, error: '저장된 원생 데이터 형식이 올바르지 않습니다' }, 500, origin); }
  return json({ ok: true, updatedAt: Number(row.updated_at), ...await responseDocument(env, app, document, auth) }, 200, origin);
}
