'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, 'books.js'), 'utf8');
function loadBooksScope(post = () => assert.fail('예기치 않은 서버 호출')) {
  const scope = vm.createContext({
    sync: { auth: () => ({ mode: 'person', id: 'teacher' }), post },
    session: { isAdmin: false, isStaffLink: true, staffId: 'teacher' },
    SYNC_APP: 'task',
    document: { addEventListener() {} },
    renderAfterSync() {},
    esc: String
  });
  vm.runInContext(source, scope);
  const evaluate = code => vm.runInContext(code, scope);
  return { scope, evaluate };
}

test('주문 집계와 중복 안내는 서버 목록의 활성 품목·학생만 보고 재시도 ID를 제외한다', () => {
  const { scope, evaluate } = loadBooksScope();
  const rosterStudent = id => ({ id });
  scope.fixtureOrders = [
    { taskId: 'order-1', bookId: 'book-a', title: '기본', stage: 'order_waiting', students: [rosterStudent('a')] },
    { taskId: 'order-1', bookId: 'book-a', title: '기본', stage: 'order_waiting', students: [rosterStudent('b')] },
    { taskId: 'order-2', bookId: 'book-a', title: '기본', stage: 'teacher_received', students: [rosterStudent('c')],
      cancelledStudents: [rosterStudent('cancelled')] },
    { taskId: 'order-3', bookId: 'book-a', title: '기본', stage: 'student_handed', students: [rosterStudent('handed')] },
    { taskId: 'order-4', bookId: 'book-a', title: '기본', stage: 'cancelled', students: [rosterStudent('cancelled')] },
    { taskId: 'order-5', title: '기본', stage: 'ordered', students: [] },
    { taskId: 'order-6', bookId: 'book-b', title: '기본', stage: 'order_waiting', students: [rosterStudent('other')] }
  ];
  evaluate('bookOrderRows = fixtureOrders');
  assert.equal(evaluate("bookPendingOrderCount({id:'book-a', title:'기본'})"), 3);
  assert.deepEqual(Array.from(evaluate("activeBookOrderStudentIds('book-a')")), ['a', 'b', 'c']);
  assert.deepEqual(Array.from(evaluate("activeBookOrderStudentIds('book-a', 'order-1')")), ['c']);
  assert.doesNotMatch(source, /state\.(tasks|checks)|applyCreatedLesson|sync\.run\(/);
  assert.doesNotMatch(source, /\/book-(?:add|edit)-review/);
});

test('주문 저장 중 먼저 시작한 조회가 있으면 후속 조회까지 기다려 최신 목록만 사용한다', async () => {
  const requests = [];
  const { evaluate } = loadBooksScope((endpoint, data) => {
    assert.equal(endpoint, '/book-issue');
    assert.equal(data.action, 'list');
    return new Promise(resolve => requests.push(resolve));
  });
  const first = evaluate('loadBookIssues(false)');
  const refresh = evaluate('loadBookIssues(true)');
  const sameRefresh = evaluate('loadBookIssues(true)');
  assert.equal(refresh, sameRefresh);
  assert.equal(requests.length, 1);
  requests[0]({ issues: [], orders: [{ taskId: 'old' }] });
  await first;
  assert.equal(requests.length, 2);
  requests[1]({ issues: [], orders: [{ taskId: 'new' }] });
  await refresh;
  assert.equal(evaluate('bookOrderRows[0].taskId'), 'new');
  assert.equal(evaluate('bookIssueLoading'), false);
});

test('조회 오류에서는 이전 주문 행을 감추고 재조회할 수 있다', async () => {
  let attempt = 0;
  const { evaluate } = loadBooksScope(async () => {
    attempt++;
    if (attempt === 2) return { issues: [] };
    return { issues: [], orders: [{ taskId: 'fixture-' + attempt }] };
  });
  await evaluate('loadBookIssues(false)');
  await evaluate('loadBookIssues(true)');
  assert.equal(evaluate('bookOrderRows.length'), 0);
  assert.match(evaluate('bookIssueError'), /목록 응답/);
  await evaluate('loadBookIssues(true)');
  assert.equal(evaluate('bookOrderRows[0].taskId'), 'fixture-3');
  assert.equal(evaluate('bookIssueError'), '');
});

test('취소와 아카 대조의 노출은 서버 행의 담당·단계·정합성·등록 상태를 따른다', () => {
  const { scope, evaluate } = loadBooksScope();
  scope.waiting = { taskId: 'order-1', owner: 'teacher', stage: 'order_waiting', taskUpdatedAt: 123 };
  scope.received = { ...scope.waiting, stage: 'teacher_received', orderDelivery: 'internal_book_v1', unitPrice: 12500 };
  assert.equal(evaluate('canCancelOrder(waiting)'), true);
  assert.equal(evaluate("canCancelOrder({...waiting, owner:'other'})"), false);
  assert.equal(evaluate("canCancelOrder({...waiting, integrity:'identity_mismatch'})"), false);
  assert.equal(evaluate('canCancelOrder(received)'), false);
  assert.match(evaluate('bookOrderActionButtons(received)'), /배부완료/);
  assert.doesNotMatch(evaluate('bookOrderActionButtons(received)'), /아카등록완료/);
  scope.session.isAdmin = true;
  assert.match(evaluate('bookOrderActionButtons(received)'), /아카등록완료/);
  assert.match(evaluate('bookOrderAcademyButtons({...received, academyCorrectionNeeded:true})'), /아카수정완료/);
});
