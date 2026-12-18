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

function makeupScheduleSubmitHarness(options = {}) {
  const values = {
    muDate: '2026-08-14', muStart: '14:00', muEnd: '14:50', muStaff: 'staff-1', ...options.values
  };
  const calls = [];
  const bindings = {
    $: id => ({ value: values[id.slice(1)] }),
    session: options.session || { isAdmin: true },
    today: () => '2026-09-08',
    showMakeupModalError: error => calls.push({ error }),
    makeupActiveStaff: id => id === 'staff-1' ? { id } : null,
    makeupRows: options.rows || [{ caseId: 'makeup-8', status: 'confirmed' }],
    makeupInstructionInput: () => ({}),
    makeupCanSchedule: () => !!(!options.session || options.session.isAdmin),
    makeupCanComplete: () => !!(!options.session || options.session.isAdmin),
    mutateMakeup: async payload => calls.push({ payload })
  };
  const source = block('function makeupDateTimeInput()', 'async function restoreMakeupSchedule');
  const api = new Function(...Object.keys(bindings), `${source}\nreturn {
    schedule: submitMakeupSchedule, reschedule: submitMakeupReschedule
  };`)(...Object.values(bindings));
  return { ...api, calls };
}

test('admin and personal staff keep a dedicated makeup route', () => {
  const render = block('function render() {', 'function renderTabs()');
  const tabs = block('function renderTabs()', '/* ── 링크로 들어온 지시서 확인');

  assert.match(render, /allowed\.push\('makeup'\)/);
  assert.match(render, /makeup: viewMakeups/);
  assert.match(render, /route === 'makeup'[\s\S]{0,100}restoreMakeupFocus/);
  assert.equal((tabs.match(/\['makeup', '보강', makeupAttentionCount\(\)\]/g) || []).length, 2);
});

test('today absence still creates one stable case after sync and today loads makeup state', () => {
  const todayView = block('function viewToday()', 'function taskRow(');
  const panel = block('function taskPanel(t, date, c, editable)', '/** 수업 출결 표시용 */');
  const request = block('function makeupRequestHtml(task, date, check)', 'function makeupIsDelayed');
  const create = block('async function createMakeupFromAbsence', 'function makeupCanComplete');
  const click = block("case 'latt':", "case 'fbtext':");

  assert.match(todayView, /!makeupLoaded && !makeupLoading/);
  assert.match(todayView, /loadMakeups\(false\)/);
  assert.match(panel, /isScheduledMakeupTask\(t\) \? makeupLessonCompleteButton\(t\) : makeupRequestHtml\(t, date, c\)/);
  assert.match(request, /check\.att !== 'A'/);
  assert.match(request, /makeupCaseForSource\(task\.id, date\)/);
  assert.ok(create.indexOf('await settleSync()') < create.indexOf("sync.post('/makeup'"));
  assert.match(create, /action: 'create_from_absence', sourceTaskId: taskId, sourceDate: date/);
  assert.match(click, /next === 'A'\) \{/);
  assert.doesNotMatch(click, /next === 'A' && date === today\(\)/);
  assert.match(click, /automatic: true, expectedUpdatedAt: savedCheck\.updatedAt/);
});

test('older absences without a case stay visible as an explicit one-tap recovery list', () => {
  const recovery = block('function makeupMissingAbsenceRows()', 'function makeupKpis');
  const view = block('function viewMakeups()', 'async function refreshMakeupsAfterConflict');
  const click = block("case 'murecover':", "case 'muprocessopen':");
  assert.match(recovery, /if \(!makeupHasSnapshot \|\| makeupLoading \|\| makeupError\) return \[\]/);
  assert.match(recovery, /existing\.has\(taskId \+ '\\|' \+ date\)/);
  assert.match(recovery, /isRegularLessonTask\(task\)/);
  assert.match(recovery, /slice\(0, 100\)/);
  assert.match(view, /makeupRecoveryHtml\(missingAbsences\)/);
  assert.match(click, /recoverMissingMakeup\(el\)/);
});

test('generated makeup lessons are never allowed to recursively create another makeup', () => {
  const helpers = block("const isLesson =", '/** 수업 지시서 제목');
  const panel = block('function taskPanel(t, date, c, editable)', '/** 수업 출결 표시용 */');
  const click = block("case 'latt':", "case 'fbtext':");

  assert.match(helpers, /const isScheduledMakeupTask =/);
  for (const marker of ['lessonInstanceType', 'makeupCaseId', 'makeupSourceTaskId']) {
    assert.match(helpers, new RegExp(marker));
  }
  assert.match(helpers, /&& !isScheduledMakeupTask\(t\)/);
  assert.match(panel, /isScheduledMakeupTask\(t\) \? makeupLessonCompleteButton\(t\)/);
  assert.match(click, /next === 'A' && isScheduledMakeupTask\(t\)/);
  assert.match(click, /promptAfterMakeupAbsence\(t, date, savedCheck.updatedAt\)/);
});

test('makeup auto-create never posts after sync failure and preserves retry state', async () => {
  const request = block('function makeupRequestHtml(task, date, check)', 'function makeupIsDelayed');
  const create = block('async function createMakeupFromAbsence', 'function makeupCanComplete');

  assert.match(create, /error\.makeupSyncFailed = true/);
  assert.match(create, /status: error\.makeupSyncFailed \? 'sync_failed' : 'create_failed'/);
  assert.match(request, /creating\.status === 'sync_failed'/);
  assert.match(request, /creating\.status === 'create_failed'/);

  let postCalls = 0;
  const createStates = new Map();
  const attendance = { att: 'A', updatedAt: 10 };
  const runCreate = new Function('state', 'getCheck', 'sync', 'isMakeupLessonTask', 'toast', 'makeupCreateStates',
    'makeupCreateKey', 'uid', 'settleSync', 'replaceMakeup', 'renderAfterSync', 'refreshMakeupsAfterConflict', 'taskExcludedFromMakeupNeeds',
    `let makeupLiveMessage = '';\n${create}\nreturn createMakeupFromAbsence;`)(
      { tasks: [{ id: 'lesson-1', studentId: 'student-1' }] },
      () => attendance,
      { auth: () => ({ mode: 'person' }), post: async () => { postCalls++; return {}; } },
      () => true, () => {}, createStates, (taskId, date) => taskId + '|' + date, () => 'operation-1',
      async () => { throw new Error('SYNC_FAILED'); }, () => {}, () => {}, async () => {}, () => false
    );
  const result = await runCreate('lesson-1', '2026-08-12', null, { automatic: true, expectedUpdatedAt: 10 });
  assert.equal(result, false);
  assert.equal(postCalls, 0);
  assert.equal(createStates.get('lesson-1|2026-08-12').status, 'sync_failed');
});

test('automatic creation cancels if attendance changes while sync runs', () => {
  const create = block('async function createMakeupFromAbsence', 'function makeupCanComplete');
  assert.match(create, /latestCheck\.att !== 'A'/);
  assert.match(create, /Number\(latestCheck\.updatedAt\) !== expectedUpdatedAt/);
  assert.match(create, /currentState\.operationId === operationId/);
  assert.ok(create.indexOf("latestCheck.att !== 'A'") < create.indexOf("sync.post('/makeup'"));
});

test('an A-to-P or incomplete correction syncs attendance first and reconciles its linked makeup case', async () => {
  const reconcile = block('async function reconcileMakeupAfterAttendanceCorrection', 'async function loadMakeups');
  const click = block("case 'latt':", "case 'fbtext':");
  const panel = block('function taskPanel(t, date, c, editable)', '/** 수업 출결 표시용 */');
  assert.match(click, /previousAttendance === 'A' && \(next === 'P' \|\| next === ''\) && isMakeupLessonTask\(t\)/);
  assert.match(click, /reconcileMakeupAfterAttendanceCorrection\(id, date, savedCheck\.updatedAt, next\)/);
  assert.match(panel, /attendanceReconcileBusy/);
  assert.match(panel, /makeupAttendanceReconcileHintHtml\(t\.id, date\)/);
  assert.ok(reconcile.indexOf('await settleSync()') < reconcile.indexOf("sync.post('/makeup'"));

  const states = new Map();
  const check = { att: 'P', updatedAt: 22 };
  const calls = [];
  let replaced = null, lessonTask = null;
  const api = new Function('makeupCreateKey', 'makeupAttendanceReconcileStates', 'uid', 'settleSync', 'getCheck',
    'renderAfterSync', 'sync', 'replaceMakeup', 'applyMakeupLessonTask', 'toast', 'loadMakeups', 'SYNC_APP',
    `let makeupLiveMessage = ''; let makeupLoaded = true;\n${reconcile}\n` +
    'return { run: reconcileMakeupAfterAttendanceCorrection, live: () => makeupLiveMessage };')(
      (taskId, date) => taskId + '|' + date, states, () => 'op-1',
      async () => { calls.push('settle'); }, () => check, () => { calls.push('render'); },
      { auth: () => ({ mode: 'person' }), post: async (_path, payload) => {
        calls.push('post');
        assert.deepEqual(payload, {
          app: 'task', auth: { mode: 'person' }, action: 'reconcile_attendance',
          sourceTaskId: 'lesson-1', sourceDate: '2026-09-03'
        });
        return {
          case: { caseId: 'mu-1', status: 'cancelled', hiddenByAttendanceCorrection: true },
          lessonTask: { id: 'makeup_lesson_mu-1', deleted: true }
        };
      } },
      row => { replaced = row; }, row => { lessonTask = row; }, message => { calls.push(message); }, async () => {}, 'task'
    );

  assert.equal(await api.run('lesson-1', '2026-09-03', 22), true);
  assert.deepEqual(calls.slice(0, 2), ['settle', 'post']);
  assert.equal(replaced.hiddenByAttendanceCorrection, true);
  assert.equal(lessonTask.deleted, true);
  assert.equal(states.has('lesson-1|2026-09-03'), false);
  assert.equal(api.live(), '출석으로 정정 · 보강건 정리됨');
  assert.ok(calls.includes('출석으로 정정 · 보강건 정리됨'));
  check.att = '';
  assert.equal(await api.run('lesson-1', '2026-09-03', 22, ''), true);
  assert.equal(api.live(), '미완료로 정정 · 보강건 정리됨');
});

test('attendance reconciliation blocks duplicate calls and keeps a precise 409 reason after attendance is saved', async () => {
  const reconcile = block('async function reconcileMakeupAfterAttendanceCorrection', 'async function loadMakeups');
  const makeApi = ({ states, settleSync, post, toast, loadMakeups }) => new Function(
    'makeupCreateKey', 'makeupAttendanceReconcileStates', 'uid', 'settleSync', 'getCheck', 'renderAfterSync',
    'sync', 'replaceMakeup', 'applyMakeupLessonTask', 'toast', 'loadMakeups', 'SYNC_APP',
    `let makeupLiveMessage = ''; let makeupLoaded = true;\n${reconcile}\nreturn reconcileMakeupAfterAttendanceCorrection;`)(
      (taskId, date) => taskId + '|' + date, states, () => 'same-operation', settleSync,
      () => ({ att: 'P', updatedAt: 31 }), () => {},
      { auth: () => ({ mode: 'person' }), post }, () => {}, () => {}, toast, loadMakeups, 'task'
    );

  let release;
  let postCount = 0;
  const racingStates = new Map();
  const racing = makeApi({
    states: racingStates,
    settleSync: () => new Promise(resolve => { release = resolve; }),
    post: async () => { postCount++; return { case: null }; },
    toast: () => {}, loadMakeups: async () => {}
  });
  const first = racing('lesson-1', '2026-09-03', 31);
  assert.equal(await racing('lesson-1', '2026-09-03', 31), false, 'pending source key cannot submit twice');
  release();
  assert.equal(await first, true);
  assert.equal(postCount, 1);

  const blockedStates = new Map();
  const messages = [];
  const conflict = new Error('이미 출결·메모가 있는 보강수업입니다');
  conflict.status = 409;
  conflict.code = 'MAKEUP_LESSON_HAS_RECORDS';
  let reloadCount = 0;
  const blocked = makeApi({
    states: blockedStates, settleSync: async () => {}, post: async () => { throw conflict; },
    toast: message => messages.push(message), loadMakeups: async force => { if (force) reloadCount++; }
  });
  assert.equal(await blocked('lesson-2', '2026-09-03', 31), false);
  const state = blockedStates.get('lesson-2|2026-09-03');
  assert.equal(state.status, 'blocked');
  assert.match(state.message, /출석으로 정정됐지만 보강 기록은 자동 삭제할 수 없음/);
  assert.match(state.message, /이미 출결·메모가 있는 보강수업입니다/);
  assert.match(state.message, /보강 탭에서 확인해 주세요/);
  assert.equal(messages.at(-1), state.message);
  assert.equal(reloadCount, 1);

  const view = block('function viewMakeups()', 'async function refreshMakeupsAfterConflict');
  assert.match(view, /filter\(row => row\.hiddenByAttendanceCorrection !== true\)/,
    'attendance-corrected cancellations are hidden from active and archive lists');
  assert.doesNotMatch(view, /row\.reason[^\n]*already_resolved/,
    'manual no-makeup rows must not be inferred from a shared reason value');
});

test('KPI counts only the simplified needed, scheduled, today, delayed, and completed states', () => {
  const source = block('function makeupIsDelayed(row, date)', 'function makeupAttentionCount()');
  const api = new Function('makeupNeedsSchedule', `${source}\nreturn { makeupIsDelayed, makeupKpiCounts };`)(row => row.status !== 'confirmed');
  const rows = [
    { status: 'review_pending', sourceDate: '2026-08-10' },
    { status: 'reviewed', sourceDate: '2026-08-11' },
    { status: 'awaiting_parent', sourceDate: '2026-08-01', proposedDate: '2026-08-10' },
    { status: 'confirmed', confirmedDate: '2026-08-11' },
    { status: 'confirmed', confirmedDate: '2026-08-09' },
    { status: 'completed', completedDate: '2026-08-08' }
  ];

  assert.deepEqual(api.makeupKpiCounts(rows, '2026-08-11'), {
    needed: 3, scheduled: 2, today: 1, overdue: 1, completed: 1
  });
  const output = block('function makeupKpis(rows)', 'function viewMakeups()');
  for (const label of ['보강 필요', '보강 예정', '오늘 / 지연', '보강 완료']) {
    assert.match(output, new RegExp(label.replace('/', '\\/')));
  }
  assert.doesNotMatch(output, /보호자 응답 대기|알림 필요/);
});

test('makeup assignee choices use stable staff ids and keep original and actual teachers separate', () => {
  const helpers = block('function makeupStaffOptionsHtml(selectedStaffId)', 'function makeupCaseForSource');
  const api = new Function('lessonRegistrationStaffList', 'esc', 'staffById',
    `${helpers}\nreturn { makeupStaffOptionsHtml, makeupOriginalStaffId, makeupDefaultStaffId, makeupActualStaffId, makeupProposedStaffId };`)(
      () => [{ id: 'staff-101', name: '가교사' }, { id: 'staff-202', name: '나교사' }],
      value => String(value || ''),
      id => ({ id, name: id === 'staff-101' ? '가교사' : '나교사' })
    );
  const options = api.makeupStaffOptionsHtml('staff-202');
  assert.match(options, /value="staff-101"/);
  assert.match(options, /value="staff-202" selected/);
  assert.doesNotMatch(options, /value="가교사"|value="나교사"/);

  const row = {
    sourceTeacherId: 'staff-101', currentTeacherId: 'staff-202', proposedStaffId: 'staff-101',
    confirmedStaffId: 'staff-202', completedStaffId: 'staff-303'
  };
  assert.equal(api.makeupOriginalStaffId(row), 'staff-101');
  assert.equal(api.makeupDefaultStaffId(row), 'staff-202');
  assert.equal(api.makeupActualStaffId(row), 'staff-303');
  assert.equal(api.makeupProposedStaffId(row), 'staff-101');
  assert.equal(api.makeupActualStaffId({ proposedStaffId: 'staff-101' }), '', 'a proposal is not an actual assignment');

  const card = block('function makeupCard(row)', 'function makeupKpis(rows)');
  assert.match(card, /원 수업 담당 ·/);
  assert.match(card, /보강 담당 ·/);
  assert.match(card, /제안 담당 ·/);
  assert.match(card, /sourceStaffId !== actualStaffId/);
  assert.match(card, />대체 담당</);
  assert.match(card, />대체 담당 제안</);
});

test('cards expose direct scheduling and completion actions', () => {
 const source = block('function makeupActions(row)', 'function openMakeupAdminProcessModal');
 const actions = new Function('session','esc','makeupCanSchedule','makeupCanComplete','makeupNeedsSchedule',source+';return makeupActions;')(
 {isAdmin:true},String,row=>row.status==='review_pending',()=>true,row=>row.status!=='confirmed'||row.absent);
 assert.match(actions({status:'review_pending'}),/보강일정 잡기/);
 assert.match(actions({status:'review_pending'}),/보강완료/);
 assert.match(actions({status:'confirmed'}),/일정 변경/);
 assert.match(actions({status:'confirmed',absent:true}),/보강일정 잡기/);
 assert.match(actions({status:'confirmed',absent:true}),/보강완료/);
 const teacherActions = new Function('session','esc','makeupCanSchedule','makeupCanComplete','makeupNeedsSchedule',source+';return makeupActions;')(
 {isAdmin:false},String,()=>false,()=>true,row=>row.absent);
 assert.doesNotMatch(teacherActions({status:'confirmed',absent:true}),/보강완료/);
 assert.equal(actions({status:'completed'}),'');
});

test('보강없음 확인창은 학생·수업·결석일·원수업일을 보여주고 확인 전 제출을 막는다', () => {
  const source = block('function makeupNoMakeupContextHtml', 'function makeupDateTimeInput');
  const calls = [];
  const api = new Function('state', 'session', 'esc', 'staffStudentCompactLabelById', 'lessonScheduleTextOn', 'lessonRegistrationIsoDate',
    'makeupOriginalStaffId', 'makeupTeacherLabel', 'MAKEUP_STATUS_LABELS', 'makeupReasonSelect', 'makeupModalErrorHtml', 'modal',
    `${source}\nreturn { makeupNoMakeupContextHtml, makeupNoMakeupModal };`)(
    { tasks: [{ id: 'lesson-1', subject: '수학', scheduleSlots: [], lessonHours: '2T' }] },
    { isAdmin: true }, value => String(value || ''),
    (id, name, grade) => `${name} ${grade}`.trim(), (task, date) => {
      assert.equal(date, '2026-09-06');
      return '토 13:00–14:50';
    }, value => value,
    row => row.sourceTeacherId, id => `${id} 선생님`, { confirmed: '보강 예정' },
    id => `<select id="${id}"></select>`, () => '', (...args) => calls.push(args)
  );
  const row = { caseId: 'mu-1', revision: 4, status: 'confirmed', studentId: 'student-1', studentName: '김학생', grade: '중2',
    subject: '수학', sourceDate: '2026-09-06', sourceTaskId: 'lesson-1', sourceTeacherId: 'teacher-1' };
  const context = api.makeupNoMakeupContextHtml(row);
  assert.match(context, /학생/);
  assert.match(context, /수학/);
  assert.match(context, /결석일자/);
  assert.match(context, /원수업일자/);
  assert.match(context, /2026-09-06/);
  assert.match(context, /id="muNoMakeupConfirm"/);
  api.makeupNoMakeupModal(row);
  assert.equal(calls.length, 1);
  assert.match(calls[0][2], /data-act="munonesubmit"/);
  assert.match(calls[0][2], /disabled/);
  const submit = block('async function submitMakeupNoMakeup', '/* ── 주간 플래너');
  assert.match(submit, /muNoMakeupConfirm/);
  assert.match(submit, /학생·수업·결석일자·원수업일자를 먼저 확인해 주세요/);
});

test('schedule, completion, and no-makeup modals use the three-action API contract', () => {
  const source = block('function makeupCanComplete(row)', '/* ── 주간 플래너');

  assert.match(source, /function makeupDateTimeModal\(row, mode\)/);
  assert.match(source, /id="muDate" type="date"/);
  assert.match(source, /id="muStart" type="time"/);
  assert.match(source, /id="muEnd" type="time"/);
  assert.match(source, /원 수업 담당 선생님/);
  assert.match(source, /id="muStaff"/);
  assert.match(source, /makeupStaffOptionsHtml\(assignedStaffId\)/);
  assert.match(source, /scheduled && !retrying && !absentCompletion \? row\.confirmedDate/);
  assert.match(source, /기존 예정일의 출결·메모는 그대로 보존됩니다/);
  assert.match(source, /mode === 'restore' \? ' disabled'/);
  assert.match(source, /action: 'schedule'[\s\S]*?\.\.\.slot, staffId: staffId/);
  assert.match(source, /action: 'reschedule'[\s\S]*?\.\.\.slot, staffId: staffId/);
  assert.match(source, /action: 'reschedule_after_absence'[\s\S]*?\.\.\.slot, staffId: staffId/);
  assert.match(source, /결석 후 재보강/);
  assert.match(source, /action: 'complete'[\s\S]*?\.\.\.slot/);
  assert.match(source, /payload\.attendanceStatus = attendanceStatus/);
  assert.match(source, /action: 'no_makeup'[\s\S]*?reason: reason/);
  assert.doesNotMatch(source, /slot\.date < today\(\)/, 'past dates remain available for scheduling and rescheduling');
  assert.match(source, /endAt > Date\.now\(\)/);
  assert.match(source, /실제 날짜·시작시간·종료시간과 출결을 입력해 주세요/);
  assert.match(source, /makeupModalErrorHtml\(\)/);
});

test('schedule and reschedule submit August dates unchanged while today is in September', async () => {
  for (const action of ['schedule', 'reschedule']) {
    const api = makeupScheduleSubmitHarness();
    await api[action]({ dataset: { case: 'makeup-8', rev: '7' } });
    assert.deepEqual(api.calls, [{ payload: {
      action, caseId: 'makeup-8', revision: 7,
      date: '2026-08-14', startTime: '14:00', endTime: '14:50', staffId: 'staff-1'
    } }]);
  }
});

test('past schedule dates still require complete time fields, a later end time, and an active assignee', async () => {
  for (const action of ['schedule', 'reschedule']) {
    for (const values of [
      { muDate: '' }, { muStart: '' }, { muEnd: '' }, { muEnd: '14:00' }, { muEnd: '13:50' }
    ]) {
      const api = makeupScheduleSubmitHarness({ values });
      await api[action]({ dataset: { case: 'makeup-8', rev: '7' } });
      assert.deepEqual(api.calls, [{ error: '날짜·시작시간·종료시간을 모두 확인해 주세요' }]);
    }
    const api = makeupScheduleSubmitHarness({ values: { muStaff: 'inactive-staff' } });
    await api[action]({ dataset: { case: 'makeup-8', rev: '7' } });
    assert.deepEqual(api.calls, [{ error: '활성 보강 담당 선생님을 선택해 주세요' }]);
  }
});

test('unauthorized scheduling is blocked and rescheduling still requires a confirmed case', async () => {
  for (const action of ['schedule', 'reschedule']) {
    for (const session of [{}, { isAdmin: false, isStaffLink: true, staffId: 'staff-1' }]) {
      const api = makeupScheduleSubmitHarness({ session });
      await api[action]({ dataset: { case: 'makeup-8', rev: '7' } });
      assert.deepEqual(api.calls, []);
    }
  }
  for (const rows of [[], [{ caseId: 'makeup-8', status: 'reviewed' }], [{ caseId: 'makeup-8', status: 'completed' }]]) {
    const api = makeupScheduleSubmitHarness({ rows });
    await api.reschedule({ dataset: { case: 'makeup-8', rev: '7' } });
    assert.deepEqual(api.calls, [{ error: '확정된 보강 일정을 다시 확인해 주세요' }]);
  }
});

test('rendered schedule dates have no minimum and direct completion retains the today maximum', () => {
  const modalSource = block('function makeupCanSchedule(row)', 'function makeupLessonTaskForCase') +
    block('function makeupDateTimeModal(row, mode)', 'function makeupNoMakeupModal');
  const bindings = {
    session: { isAdmin: true }, today: () => '2026-09-08', esc: String,
    makeupOriginalStaffId: () => 'staff-1', makeupDefaultStaffId: () => 'staff-1',
    makeupStaffOptionsHtml: () => '<option value="staff-1">선생님</option>',
    makeupTeacherLabel: () => '선생님', staffStudentCompactLabelById: () => '테스트 원생',
    MAKEUP_COMPLETION_ATTENDANCE_OPTIONS: [['P', '출석'], ['L', '지각'], ['E', '조퇴']],
    makeupScheduledAttendance: () => ({ value: 'P' }), makeupAttendanceLabel: () => '출석',
    makeupModalErrorHtml: () => '',
    modal: (title, body) => { rendered = body; }
  };
  let rendered;
  const open = new Function(...Object.keys(bindings), `${modalSource}\nreturn makeupDateTimeModal;`)(...Object.values(bindings));
  const pending = { caseId: 'makeup-8', revision: 7, status: 'reviewed', studentId: 'student-8' };
  const scheduled = { ...pending, status: 'confirmed', confirmedDate: '2026-08-14',
    confirmedStartTime: '14:00', confirmedEndTime: '14:50', confirmedStaffId: 'staff-1' };
  const dateInput = () => {
    const input = rendered.match(/<input\b[^>]*id="muDate"[^>]*>/);
    assert.ok(input, 'the modal renders its date control');
    return input[0];
  };

  open(pending, 'schedule');
  assert.doesNotMatch(dateInput(), /\bmin=|\bmax=|\bdisabled\b/);
  open(scheduled, 'reschedule');
  assert.match(dateInput(), /value="2026-08-14"/);
  assert.doesNotMatch(dateInput(), /\bmin=|\bdisabled\b/);
  open(pending, 'complete');
  assert.match(dateInput(), /max="2026-09-08"/);
  open(scheduled, 'complete');
  assert.match(dateInput(), /value="2026-08-14"/);
  assert.doesNotMatch(dateInput(), /\bdisabled\b/);
  open(scheduled, 'restore');
  assert.match(dateInput(), /value="2026-08-14"[^>]*\bdisabled\b/);

  bindings.session.isAdmin = false;
  bindings.session.isStaffLink = true;
  bindings.session.staffId = 'staff-1';
  open({ ...pending, currentTeacherId: 'staff-1' }, 'schedule');
  assert.doesNotMatch(dateInput(), /\bmin=|\bmax=|\bdisabled\b/);
  assert.match(rendered, /id="muStaff" type="hidden" value="staff-1"/);
  bindings.session.staffId = 'staff-2';
  for (const mode of ['schedule', 'reschedule', 'restore', 'complete']) {
    rendered = undefined;
    open(scheduled, mode);
    assert.equal(rendered, undefined, `${mode} cannot bypass the existing authority check`);
  }
});

test('allowing past schedules does not allow completion before the lesson ends', async () => {
  const source = block('async function submitMakeupComplete(button)', 'async function submitMakeupNoMakeup');
  for (const date of ['2026-09-08', '2026-09-09']) {
    for (const status of ['reviewed', 'confirmed']) {
      const calls = [];
      const bindings = {
        makeupRows: [{ caseId: 'makeup-8', status }], makeupCanComplete: () => true,
        session: { isAdmin: true },
        makeupDateTimeInput: () => ({ date, startTime: '14:00', endTime: '14:50' }),
        showMakeupModalError: error => calls.push({ error }),
        Date: { parse: Date.parse, now: () => Date.parse('2026-09-08T12:00:00+09:00') },
        mutateMakeup: async payload => calls.push({ payload })
      };
      const submit = new Function(...Object.keys(bindings), `${source}\nreturn submitMakeupComplete;`)(...Object.values(bindings));
      await submit({ dataset: { case: 'makeup-8', rev: '7' } });
      assert.deepEqual(calls, [{ error: '아직 종료되지 않은 시간은 보강완료로 저장할 수 없습니다' }]);
    }
  }
});

test('scheduled completion syncs first and lets the server judge P/L/E while direct completion seals attendance', async () => {
  const source = block('async function submitMakeupComplete(button)', 'async function submitMakeupNoMakeup');
  const makeSubmit = ({ row, session, elements, calls, settleSync = async () => {} }) => new Function(
    'makeupRows', 'makeupCanComplete', 'makeupDateTimeInput', 'showMakeupModalError',
    'MAKEUP_COMPLETION_ATTENDANCE_OPTIONS', 'session', '$', 'makeupActiveStaff', 'mutateMakeup',
    'clearMakeupModalError', 'settleSync', `${source}\nreturn submitMakeupComplete;`)(
      [row], () => true, () => ({ date: '2020-01-01', startTime: '10:00', endTime: '10:50' }),
      message => { calls.push({ error: message }); return false; }, [['P', '출석'], ['L', '지각'], ['E', '조퇴']], session,
      id => elements[id.slice(1)] || null, id => id === 'staff-2' ? { id } : null,
      async payload => { calls.push({ payload }); }, () => { calls.push({ clear: true }); },
      async () => { calls.push({ settle: true }); await settleSync(); }
    );

  const scheduledCalls = [];
  await makeSubmit({
    row: { caseId: 'mu-1', revision: 2, status: 'confirmed', confirmedDate: '2020-01-02' },
    session: { isAdmin: false }, elements: {}, calls: scheduledCalls
  })({ dataset: { case: 'mu-1', rev: '2' }, disabled: false, isConnected: true });
  assert.deepEqual(scheduledCalls, [
    { clear: true }, { settle: true },
    { payload: { action: 'complete', attendanceStatus: 'P', caseId: 'mu-1', revision: 2, date: '2020-01-01', startTime: '10:00', endTime: '10:50' } }
  ]);

  const syncFailureCalls = [];
  await makeSubmit({
    row: { caseId: 'mu-sync', revision: 1, status: 'confirmed', confirmedDate: '2020-01-02' },
    session: { isAdmin: true }, elements: {}, calls: syncFailureCalls,
    settleSync: async () => { throw new Error('SYNC_FAILED'); }
  })({ dataset: { case: 'mu-sync', rev: '1' }, disabled: false, isConnected: true });
  assert.deepEqual(syncFailureCalls, [
    { clear: true }, { settle: true },
    { error: '보강 출결을 서버에 동기화하지 못했습니다. 연결을 확인한 뒤 다시 시도해 주세요' }
  ]);

  const directCalls = [];
  await makeSubmit({
    row: { caseId: 'mu-2', revision: 4, status: 'reviewed' },
    session: { isAdmin: true },
    elements: { muStaff: { value: 'staff-2' }, muAttendanceStatus: { value: 'L' } }, calls: directCalls
  })({ dataset: { case: 'mu-2', rev: '4' } });
  assert.deepEqual(directCalls, [{ payload: {
    action: 'complete', caseId: 'mu-2', revision: 4,
    date: '2020-01-01', startTime: '10:00', endTime: '10:50',
    staffId: 'staff-2', attendanceStatus: 'L'
  } }]);
});

test('completed and no-makeup cards leave active grid and remain in a collapsed archive', () => {
  const view = block('function viewMakeups()', 'async function refreshMakeupsAfterConflict');
  const schedule = block('function makeupScheduleHtml(row)', 'function makeupActions(row)');

  assert.match(view, /const active = rows\.filter\(row => !\['completed', 'cancelled'\]\.includes\(row\.status\)\)/);
  assert.match(view, /const archived = rows\.filter\(row => \['completed', 'cancelled'\]\.includes\(row\.status\)\)/);
  assert.match(view, /<details class="card makeup-archive">/);
  assert.match(view, /지난 보강 기록/);
  assert.doesNotMatch(view, /<details class="card makeup-archive" open/);
  assert.match(schedule, /row\.completedDate/);
  assert.match(schedule, /row\.completedStartTime/);
  assert.match(schedule, /row\.completedEndTime/);
  assert.match(schedule, /실제 보강/);
});

test('source absence shows makeup completion and list loads the full server limit', () => {
  const helper = block('function makeupCaseForSource', 'function makeupCreateKey');
  const row = block('function taskRow(', 'const LESSON_MEMO_FIELDS');
  const load = block('async function loadMakeups(force)', 'function makeupReasonSelect');

  assert.match(helper, /check\.att !== 'A'/);
  assert.match(helper, /linked\.status !== 'completed'/);
  assert.match(helper, /보강완료/);
  assert.match(helper, /makeupActualStaffId\(linked\)/);
  assert.match(helper, /makeupTeacherLabel/);
  assert.match(row, /makeupCompletionTagHtml\(t, date, c\)/);
  assert.match(load, /action: 'list', limit: 500/);
  assert.match(load, /\['makeup', 'today', 'week', 'schedule'\]\.includes\(route\)/);
});

test('schedule response applies the authoritative generated lesson task and completion invalidates every related view', () => {
  const mutation = block('async function refreshMakeupCompletionViews', 'async function createMakeupFromAbsence');

  assert.match(mutation, /result\.lessonTask && result\.lessonTask\.id/);
  assert.match(mutation, /state\.tasks\.findIndex/);
  assert.match(mutation, /state\.tasks\.push\(result\.lessonTask\)/);
  assert.match(mutation, /state\.tasks\[taskIndex\] = result\.lessonTask/);
  assert.match(mutation, /payload\.action === 'schedule'/);
  assert.match(mutation, /await sync\.run\(\)/);
  assert.match(mutation, /payload\.action === 'complete'[^\n]*refreshMakeupCompletionViews\(\)/);
  assert.match(mutation, /await settleSync\(\)/);
  assert.match(mutation, /sessionPackLoaded = false/);
  assert.match(mutation, /await loadSessionPacks\(true\)/);
  assert.match(mutation, /session4LedgerLoadedSignature = ''/);
  assert.match(mutation, /await loadSession4Ledger\(true\)/);
});

test('completion refresh waits for task sync and reloads both session ledgers in order', async () => {
  const helper = block('async function refreshMakeupCompletionViews()', 'async function mutateMakeup');
  const calls = [];
  const api = new Function('settleSync', 'loadSessionPacks', 'loadSession4Ledger',
    `let sessionPackLoading = false, sessionPackLoaded = true, sessionPackError = '';
     let session4LedgerLoading = false, session4LedgerLoadedSignature = 'old', session4LedgerError = '';
     const session = { isAdmin: true }; const rosterDb = { students: [] };
     ${helper}
     return { run: refreshMakeupCompletionViews, state: () => ({ sessionPackLoaded, session4LedgerLoadedSignature }) };`)(
      async () => { calls.push('sync'); },
      async force => { assert.equal(force, true); calls.push('packs'); },
      async force => { assert.equal(force, true); calls.push('ledger'); }
    );

  assert.equal(await api.run(), true);
  assert.deepEqual(calls, ['sync', 'packs', 'ledger']);
  assert.deepEqual(api.state(), { sessionPackLoaded: false, session4LedgerLoadedSignature: '' });
});

test('makeup lessons have text and color distinction on teacher cards and every manager schedule view', () => {
  const row = block('function taskRow(', 'const LESSON_MEMO_FIELDS');
  const makeupCard = block('function makeupCard(row)', 'function makeupMissingAbsenceRows');
  const timeline = block('function scheduleTimelineHtml', 'function scheduleTimelineModal');
  const modal = block('function scheduleTimelineModal', 'function scheduleSimpleRow');
  const simple = block('function scheduleSimpleRow', 'function scheduleRowsHtml');
  const session = block('function scheduleSessionRow', 'function scheduleWeekCardsHtml');
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

  assert.match(row, /is-makeup-lesson/);
  assert.match(row, /makeup-lesson">보강수업/);
  assert.match(row, /makeupSourceDate/);
  assert.match(row, /원수업일/);
  assert.match(makeupCard, /row\.sourceDate/);
  assert.match(makeupCard, /sourceDateTag/);
  assert.match(timeline, /schedule-legend-dot makeup/);
  assert.match(timeline, /isScheduledMakeupTask\(entry\.task\)/);
  assert.match(timeline, /'is-makeup'/);
  assert.match(timeline, /보강 ·/);
  assert.match(modal, /makeup-lesson">보강수업/);
  assert.match(simple, /makeup \? ' is-makeup'/);
  assert.match(session, /tasks\.some\(isScheduledMakeupTask\)/);
  assert.match(session, /makeup-lesson">보강/);
  assert.match(css, /\.task\.is-makeup-lesson/);
  assert.match(css, /\.schedule-timeline-block\.is-makeup/);
  assert.match(css, /\.schedule-list-row\.is-makeup/);
});

test('conflicts reload safely and completion refreshes session-pack impact', () => {
  const mutations = block('async function refreshMakeupsAfterConflict', 'async function createMakeupFromAbsence');
  assert.match(mutations, /Number\(error && error\.status\) === 409/);
  assert.match(mutations, /loadMakeups\(true\)/);
  assert.match(mutations, /result\.sessionPackImpact/);
  assert.match(mutations, /pack_identity_mismatch/);
  assert.match(mutations, /await loadSessionPacks\(true\)/);
  assert.match(mutations, /Number\(impact\.delta\) === 1/);
  assert.match(mutations, /완료는 저장됨 · 최신 화면은 새로고침해 주세요/);
});

test('mobile layouts keep one column and 44px makeup actions', () => {
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  assert.match(css, /@media \(max-width: 600px\)[\s\S]*?\.makeup-grid \{ grid-template-columns: 1fr; \}/);
  assert.match(css, /\.makeup-actions \.btn, \.makeup-request \{ min-height: 44px; \}/);
  assert.match(css, /html\.person-mobile \.makeup-grid \{ grid-template-columns: 1fr; \}/);
});

test('click routing covers only the simplified makeup transitions', () => {
  const click = block("case 'murefresh':", '/* 날짜 */');
  for (const action of ['murefresh', 'mucreate', 'muschedule', 'muschedulesubmit', 'mucompleteopen',
    'mureschedule', 'mureschedulesubmit', 'muretryafteropen', 'muretryaftersubmit',
    'mucompletesubmit', 'munone', 'munonesubmit']) {
    assert.match(click, new RegExp(`case '${action}'`));
  }
  for (const oldAction of ['mureviewrequired', 'mureviewnot', 'mupropose', 'muconfirm', 'mucancel', 'mucomplete']) {
    assert.doesNotMatch(click, new RegExp(`case '${oldAction}'`));
  }
});

test('makeup UI stores no guardian contact and only has the bounded internal instruction textarea', () => {
  const source = block('/* ── 보강 —', '/* ── 주간 플래너');
  assert.doesNotMatch(source, /guardianPhone|parentPhone|phone|contact|상담메모|prompt\s*\(/i);
  assert.equal((source.match(/<textarea/g) || []).length, 1);
  assert.match(source, /id="muInstruction" rows="4" maxlength="1500"/);
  assert.match(source, /정해진 운영 사유만 기록합니다/);
});

test('makeup attendance cards distinguish attendance from completion and expired missing checks',()=>{
 const source=block('function makeupAttendanceHtml(row)', 'function makeupScheduleHtml(row)');
 const render=new Function('makeupScheduledAttendance','makeupAttendanceLabel','esc',source+';return makeupAttendanceHtml;')(
 row=>({value:row.att||''}),v=>({P:'출석',L:'지각',E:'조퇴'})[v],String);
 for(const [att,label] of [['P','출석'],['L','지각'],['E','조퇴']]) assert.match(render({status:'confirmed',att}),new RegExp(label+' · 완료 처리 전'));
 assert.match(render({status:'confirmed',att:'A'}),/결석 · 재보강 필요/);
 assert.match(render({status:'confirmed',confirmedDate:'2000-01-01',confirmedEndTime:'10:00'}),/출결 미입력 · 확인 필요/);
 assert.match(render({status:'confirmed',confirmedDate:'2099-01-01',confirmedEndTime:'10:00'}),/보강 예정/);
 assert.match(render({status:'completed',att:'A'}),/보강완료/);
 assert.equal(render({status:'review_pending'}),'');
 assert.equal(render({status:'cancelled'}),'');
});
