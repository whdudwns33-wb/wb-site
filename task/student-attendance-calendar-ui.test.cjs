const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

function block(from, to) {
  const start = html.indexOf(from);
  const end = html.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, `${from} 블록을 찾을 수 없습니다`);
  return html.slice(start, end);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

test('첫12회 원장의 지난 회차도 12회 크기를 보존한다', () => {
  const source = block('function session4LedgerCycles(summary)', 'function session4LedgerCardHtml(student)');
  const api = new Function('esc', 'session4LedgerAttendanceHtml', source + '\nreturn { session4LedgerHistoryHtml };')(
    escapeHtml, () => '출결');
  const rendered = api.session4LedgerHistoryHtml({ studentId: 'example', cycles: [
    { cycleStartDate: '2026-08-01', cycleSize: 12, attendanceCount: 12, status: 'complete', entries: [] },
    { cycleStartDate: '2026-09-01', cycleSize: 4, attendanceCount: 1, status: 'open', entries: [] }
  ] });
  assert.match(rendered, /12회 중 12회 출석/);
  assert.match(html, /data-rse-initial-cycle-size/);
  assert.match(html, /첫 12회 \/ 이후 4회/);
});

test('회차제 학생 정보는 동적 시작일 다음에 현재 4회 중 출석 횟수를 표시한다', () => {
  const source = block('function rosterStudentInfoHtml(student, lessonReferences, taskId)', 'function rosterTransitionListsHtml(');
  const start = source.indexOf('data-student-cycle-start');
  const count = source.indexOf('data-student-cycle-count');

  assert.ok(start >= 0 && count > start, '회차 시작일 바로 다음에 현재 회차 출석이 있어야 한다');
  assert.match(source, /data-fallback="' \+ esc\(student\.sessionCycleStartDate \|\| '미지정'\)/);
  assert.match(source, /<b>현재 회차 출석<\/b>/);
  assert.match(html, /'현재 ' \+ size \+ '회 중 ' \+ count \+ '회 출석'/);
  assert.match(html, /시작일 입력 대기 · 회차 계산\/수강료 안내 대기/);
  assert.match(html, /element\.textContent = String\(result\.cycleStartDate \|\| element\.dataset\.fallback \|\| '미지정'\)/);
});

test('학생 정보의 출결 달력은 월 이동과 출석·지각·결석·조퇴 색상 및 같은 날 다중 기록을 제공한다', () => {
  const calendarSource = block('const STUDENT_ATTENDANCE_STATUS = {', 'function rosterStudentLessonsHtml(student)');
  const api = new Function('today', 'parseYmd', 'ymd', 'esc', 'state', 'staffById',
    `${calendarSource}\nreturn { studentAttendanceMonthShift, studentAttendanceCalendarHtml };`)(
      () => '2026-09-04', value => {
        const [year, month, day] = value.split('-').map(Number);
        return new Date(year, month - 1, day);
      }, date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
      escapeHtml,
      { tasks: [
        { id: 'lesson-a', subject: '수학', staffId: 'staff-a' },
        { id: 'lesson-b', subject: '영어', staffId: 'staff-b' }
      ] }, id => ({ 'staff-a': { name: '김남기' }, 'staff-b': { name: '김혜지' } }[id] || null)
    );

  assert.equal(api.studentAttendanceMonthShift('2026-01', -1), '2025-12');
  assert.equal(api.studentAttendanceMonthShift('2026-12', 1), '2027-01');
  const rendered = api.studentAttendanceCalendarHtml({
    studentId: '12345678',
    closureDays: ['2026-09-04'],
    attendance: [
      { date: '2026-09-04', status: 'P', taskId: 'lesson-a' },
      { date: '2026-09-04', status: 'A', taskId: 'lesson-b' },
      { date: '2026-09-08', status: 'L', taskId: 'lesson-a' },
      { date: '2026-09-09', status: 'E', taskId: 'lesson-b' },
      { date: '2026-08-31', status: 'P', taskId: 'lesson-a' }
    ]
  }, '2026-09');

  assert.match(rendered, /2026년 9월 출결/);
  assert.match(rendered, /2026-09-04 출석, 결석 · 학원 휴강/);
  assert.match(rendered, /has-mixed is-today/);
  assert.equal((rendered.match(/student-attendance-mark is-present/g) || []).length >= 2, true);
  for (const state of ['is-present', 'is-late', 'is-absent', 'is-early']) assert.match(rendered, new RegExp(state));
  assert.match(rendered, /수학 · 김남기 선생님/);
  assert.match(rendered, /영어 · 김혜지 선생님/);
  assert.doesNotMatch(rendered, /08\/31/);
  assert.match(rendered, /data-act="studentattendancemonth"/);
});

test('관리자와 담당 선생님 학생 정보 진입점 모두 stable studentId로 서버 달력을 불러온다', () => {
  const rosterPopup = block('function showRosterStudentInfo(studentId)', 'function showRosterStudentLessons(studentId)');
  const lessonPopup = block('function showTodayLessonBriefing(taskId, lessonDate)', 'let lessonBriefingEditor');
  const loader = block('async function loadStudentAttendance(', 'function rosterStudentLessonsHtml(student)');

  assert.match(rosterPopup, /loadStudentAttendance\(student\.id, today\(\)\.slice\(0, 7\)\)/);
  assert.match(lessonPopup, /if \(student\) loadStudentAttendance\(student\.id, today\(\)\.slice\(0, 7\)\)/);
  assert.match(loader, /sync\.post\('\/student-attendance'/);
  assert.match(loader, /action: 'get', studentId: String\(studentId\), month: selectedMonth/);
  assert.match(loader, /data-act="studentattendanceretry"/);
  assert.match(html, /querySelectorAll\('\[data-student-attendance-calendar\]:not\(\[data-loaded="true"\]\)'\)/);
});

test('출결 응답 전에 같은 학생 팝업이 열려도 명단과 팝업을 각각 갱신한다', async () => {
  const pending = [];
  const list = { dataset: {}, isConnected: true };
  const popup = { dataset: {}, isConnected: true };
  let selected = list;
  const load = require('node:vm').runInNewContext('(' + block('async function loadStudentAttendance(', 'function rosterStudentLessonsHtml(student)').trim() + ')', {
    studentAttendancePanelFor: () => selected, studentAttendanceRequestSerial: 0,
    loadAcademyClosures: async () => {}, academyClosureDays: new Set(['2026-12-25']),
    sync: { auth: () => true, post: () => new Promise(resolve => pending.push(resolve)) },
    SYNC_APP: 'test', esc: escapeHtml, applyStudentCycleSummary() {}, studentAttendanceCalendarHtml: result => result.label
  });
  const first = load('a', '2026-12', list);
  selected = popup;
  const second = load('a', '2026-12');
  pending[1]({ studentId: 'a', label: '팝업' });
  pending[0]({ studentId: 'a', label: '명단' });
  await Promise.all([first, second]);
  assert.equal(list.innerHTML, '명단');
  assert.equal(popup.innerHTML, '팝업');
  assert.equal(list.dataset.requestId, undefined);
});

test('회차제·클리닉은 보강 필요 생성을 건너뛴다', () => {
  const request = block('function makeupCreateKey(taskId, date)', 'function makeupIsDelayed(row, date)');
  const create = block('async function createMakeupFromAbsence(taskId, date, button, options)', 'function manualMakeupStudents()');
  const click = block('/* 보강 */', '/* 날짜 */');
  const attendanceClick = block("case 'latt':", "case 'fbtext':");

  assert.match(request, /taskExcludedFromMakeupNeeds\(task\)/);
  assert.match(request, /회차제·클리닉 수업은 보강 필요를 자동 생성하지 않습니다/);
  assert.match(create, /taskExcludedFromMakeupNeeds\(task\)/);
  assert.match(create, /creationMode: automatic \? 'automatic' : 'manual'/);
  assert.match(create, /SESSION4_AUTOMATIC_MAKEUP_DISABLED/);
  assert.match(click, /\{ automatic: false \}/);
  assert.match(attendanceClick, /next === 'A' && taskExcludedFromMakeupNeeds\(t\)/);
  assert.match(attendanceClick, /회차제·클리닉은 보강을 자동 생성하지 않습니다/);
});

test('회차 탭 최상단 원장은 roster에서 회차제로 분류된 학생만 표시하고 기존 수업별 원장을 보존한다', () => {
  const ledger = block('function session4LedgerStudents()', 'function viewSessionPacks()');
  const view = block('function viewSessionPacks()', 'async function createSessionPack(button)');

  assert.match(ledger, /String\(student && student\.billingMode \|\| 'monthly'\) === 'session4'/);
  assert.match(ledger, /!rosterStudentTransition\(student\)/);
  assert.match(ledger, /String\(student\.start\) <= currentMonth/);
  assert.match(ledger, /String\(student\.end\) > currentMonth/);
  assert.match(ledger, /sync\.post\('\/student-attendance'/);
  assert.match(ledger, /action: 'list'/);
  assert.match(ledger, /result && result\.students/);
  assert.doesNotMatch(ledger, /Promise\.all\(students\.map/);
  assert.doesNotMatch(ledger, /throughDate/);
  assert.match(ledger, /회차제 학생 원장/);
  assert.match(ledger, /월제 원생은 포함하지 않습니다/);
  assert.match(ledger, /현재 회차 시작일/);
  assert.match(ledger, /완료된 지난 회차/);
  assert.ok(view.indexOf('session4StudentLedgerHtml()') < view.indexOf('회차제 수업'), '학생 원장이 기존 수업별 원장보다 위에 있어야 한다');
  assert.match(view, /sessionPackCreateHtml\(\)/);
  assert.match(view, /sessionPackKpis\(rows\)/);
  assert.match(view, /rows\.map\(sessionPackCard\)/);
});

test('회차제 학생 원장 카드는 학교·학년과 현재 횟수 및 회차 출석일을 표시한다', () => {
  const ledger = block('function session4LedgerAttendanceHtml(rows)', 'function viewSessionPacks()');

  assert.match(ledger, /studentSchoolGradeDetailLabel\(student\)/);
  assert.ok(ledger.includes("count + '/' + size + '회"));
  assert.match(ledger, /현재 ' \+\s*size \+ '회 중 출석/);
  for (const state of ["P: { label: '출석'", "L: { label: '지각'", "A: { label: '결석'", "E: { label: '조퇴'"]) {
    assert.match(html, new RegExp(state.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(ledger, /session4LedgerAttendanceHtml\(currentAttendance\)/);
  assert.match(ledger, /session4LedgerHistoryHtml\(summary\)/);
  assert.match(ledger, /const currentCycle = cycles\.at\(-1\) \|\| null/);
  assert.match(ledger, /cycles\.slice\(0, -1\)\.filter\(cycle => cycle\.complete\)/);
  assert.match(ledger, /cycle\.status === 'complete'/);
  assert.match(ledger, /cycle\.completedAt/);
  assert.match(html, /case 'session4ledgerrefresh'/);
});

test('수업별 회차권이 없어도 roster 회차제 학생은 23시 50분 이후 출결이 잠긴다', () => {
  const attendanceState = block('function sessionPackAttendanceState(task, date)', 'function sessionPackAttendanceHintHtml(task, date, check, attendanceState)');

  assert.match(attendanceState, /const rosterSession4 = typeof taskUsesSession4Billing === 'function' && taskUsesSession4Billing\(task, date\)/);
  assert.match(attendanceState, /if \(!pack && !rosterSession4\) return null/);
  assert.match(attendanceState, /date < current\.date \|\| \(date === current\.date && current\.minute >= SESSION_PACK_ATTENDANCE_CUTOFF_MINUTE\)/);
  assert.match(attendanceState, /locked: reflected \|\| cutoffReached/);
  const attendanceClick = block("case 'latt':", "case 'fbtext':");
  assert.match(attendanceClick, /attendanceState && attendanceState\.locked/);
  assert.match(attendanceClick, /회차제 출결은 당일 23:50에 마감되어 변경할 수 없습니다/);
});

test('학생 단위 4회제는 설정 시작일 당일부터만 적용되고 그 전 수업은 월제 또는 legacy 규칙을 따른다', () => {
  const source = block('function taskUsesSession4Billing(task, referenceDate)', 'function makeupRequestHtml(task, date, check)');
  const student = { id: '12345678', billingMode: 'session4', sessionCycleStartDate: '2026-09-01' };
  const usesSession4 = new Function('rosterStudentByStableId', 'today', `${source}\nreturn taskUsesSession4Billing;`)(
    id => id === student.id ? student : null,
    () => '2026-09-04'
  );

  assert.equal(usesSession4({ studentId: student.id }, '2026-08-31'), false);
  assert.equal(usesSession4({ studentId: student.id }, '2026-09-01'), true);
  assert.equal(usesSession4({ studentId: student.id }, '2026-09-04'), true);
  assert.equal(usesSession4({ studentId: student.id }), true, '날짜 생략 시 오늘 기준으로 판단한다');
  assert.equal(usesSession4({ studentId: 'other' }, '2026-09-04'), false);
  assert.equal(usesSession4({ studentId: student.id }, 'invalid-date'), true, '잘못된 선택값은 오늘로 안전하게 대체한다');

  student.sessionCycleStartDate = '';
  assert.equal(usesSession4({ studentId: student.id }, '2026-09-04'), true, '시작일 대기 중에도 자동 결석보강은 생성하지 않는다');
  student.sessionBillingSubject = '독해사고력';
  assert.equal(usesSession4({ studentId: student.id, subject: '수학' }, '2026-09-04'), false);
  assert.equal(usesSession4({ studentId: student.id, subject: '독해사고력' }, '2026-09-04'), true);
  const attendanceState = block('function sessionPackAttendanceState(task, date)', 'function sessionPackAttendanceHintHtml(task, date, check, attendanceState)');
  const getState = new Function('sessionPackForLessonTask', 'taskUsesSession4Billing', 'rosterStudentByStableId', `${attendanceState}\nreturn sessionPackAttendanceState;`)(() => null, usesSession4, () => student);
  assert.equal(getState({ studentId: student.id, subject: '독해사고력' }, '2026-09-04'), null, '시작일 대기 중에는 출결을 잠그지 않는다');
});
