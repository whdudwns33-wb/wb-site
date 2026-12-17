const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');

const html = readFileSync(join(__dirname, 'index.html'), 'utf8');
function block(start, end) {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return html.slice(from, to);
}

test('hidden staff leave the usual lists while the directory retains a restore action', async () => {
  const enabled = { id: 'active', name: '표시 직원', updatedAt: 1 };
  const hidden = { id: 'former', name: '숨긴 직원 예시', updatedAt: 2, hiddenFromStaffList: true };
  const removed = { id: 'removed', name: '삭제 직원', deleted: true };
  const state = { staff: [enabled, hidden, removed] };
  const seen = [];
  const session = { isAdmin: true, isStaffLink: false };
  const context = {
    state, session,
    staffById: id => state.staff.find(staff => staff.id === id),
    staffWorkRole: () => 'teacher', initials: name => name.slice(0, 1), esc: String,
    tasksForStaff: () => [{ deleted: false }], isBookOrderWorkTask: () => false,
    sync: {
      auth: () => ({ mode: 'task_director' }),
      post: async (path, request) => {
        seen.push([path, request.staffId, request.hidden, request.expectedUpdatedAt]);
        return { staffId: request.staffId, hidden: request.hidden, updatedAt: request.expectedUpdatedAt + 1 };
      }
    },
    SYNC_APP: 'task', save() {}, render() {}, toast() {}
  };
  const program = [
    block('const liveStaff =', '/** 통계에 넣을 사람'),
    block('function todayStaffList()', 'function emptyStaffCard()'),
    block('function viewStaffAdmin()', '/* ── 보호자 공지'),
    '({ viewStaffAdmin, staffSwitcher, lessonRegistrationStaffList, setStaffListVisibility })'
  ].join('\n');
  const ui = runInNewContext(program, context);
  const ids = rows => Array.from(rows, staff => staff.id);
  assert.deepEqual(ids(ui.lessonRegistrationStaffList()), ['active']);
  assert.deepEqual(ids(ui.lessonRegistrationStaffList('former')).sort(), ['active', 'former']);
  assert.doesNotMatch(ui.staffSwitcher('active'), /숨긴 직원 예시|삭제 직원/);
  const [normal, archived] = ui.viewStaffAdmin().split('data-persist-key="hidden-staff-list"');
  assert.match(normal, /표시 직원 목록에서 숨기기/);
  assert.doesNotMatch(normal, /숨긴 직원 예시|삭제 직원/);
  assert.match(archived, /숨긴 직원 예시 목록에 다시 표시/);
  await ui.setStaffListVisibility('former', { disabled: false, isConnected: true });
  assert.deepEqual(seen, [['/staff-visibility', 'former', false, 2]]);
  assert.equal(hidden.hiddenFromStaffList, false);
  assert.doesNotMatch(ui.viewStaffAdmin(), /data-persist-key="hidden-staff-list"/);
});
