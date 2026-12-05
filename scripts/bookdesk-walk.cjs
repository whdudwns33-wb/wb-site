'use strict';

// PLAYWRIGHT_MODULE=/path/to/playwright node scripts/bookdesk-walk.cjs /path/to/screens
// --serve는 내장 브라우저로 직접 걸어 볼 때만 사용한다. Ctrl-C로 종료한다.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const directorToken = 'a'.repeat(64);
const personToken = 'b'.repeat(64);
const workToken = 'c'.repeat(64);
const bootstrapCode = 'd'.repeat(64);
const staffId = 'fixture-teacher';
const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date());
const students = [
  { id: 'fixture-a', name: '합성학생 가', school: '합성초등학교', grade: '3', start: '2026-01' },
  { id: 'fixture-b', name: '합성학생 나', school: '중', grade: '중2', start: '2026-01' }
];
const sampleBooks = [
  { id: 'fixture-book', title: '합성 수학 기본', vendor: '동아출판사', subject: '수학', level: '초3',
    units: [{ title: '합성 단원', sections: ['도입', '연습'] }] },
  { id: 'fixture-batch', title: '합성 수학 응용', vendor: '동아출판사', subject: '수학', level: '초3', units: [] }
];
const assignment = { id: 'fixture-assignment', studentId: students[0].id, name: students[0].name,
  bookId: sampleBooks[0].id, teacher: '합성교사', at: '도입', perWeek: 1, goal: '' };
const mime = { '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

function fixture() {
  const at = Date.now();
  const own = { owner: staffId, teacherName: '합성교사', students: [students[0]], quantity: 1, revision: 0,
    taskUpdatedAt: at, orderRequestedAt: at, vendorName: '동아출판사', orderDelivery: 'scheduled_batch_v1', itemIndex: 0 };
  const history = [
    { ...own, taskId: 'fixture-history', bookId: 'fixture-review', title: '합성 국어 기록', stage: 'student_handed',
      studentHandedAt: at, academyRegisteredAt: at, unitPrice: 19000, owner: 'fixture-other', teacherName: '합성 관리자' },
    { ...own, taskId: 'fixture-price', bookId: 'fixture-price-book', title: '합성 금액 미입력', stage: 'ordered', canSetUnitPrice: true },
    { ...own, taskId: 'fixture-link', title: sampleBooks[1].title, stage: 'ordered', needsStudentLink: true, canLinkStudents: true, students: [], unitPrice: 10000 },
    { ...own, taskId: 'fixture-retry', bookId: 'fixture-failed', title: '합성 발송 실패', stage: 'order_failed', unitPrice: 10000 },
    { ...own, taskId: 'fixture-existing', bookId: sampleBooks[0].id, title: sampleBooks[0].title, stage: 'order_waiting', unitPrice: 10000 }
  ];
  return { orders: history, issues: [{ assignmentId: assignment.id, studentId: assignment.studentId, bookId: assignment.bookId,
    studentName: assignment.name, teacher: assignment.teacher, status: 'unissued', revision: 0 }], requests: [], rejected: [],
    work: false, failList: false, failCreateResponse: false, addRequests: [], editRequests: [], reviewed: false, consumed: false };
}

function respond(state, req, endpoint, data) {
  const expiresAt = Date.now() + 600000;
  const authRole = data.auth?.mode === 'person' ? 'teacher' : 'admin';
  const workStatus = { required: true, authRole: 'teacher', staffId, staffName: '합성교사', configured: true,
    active: state.work && data.auth?.workSession === workToken, workDate: date, expiresAt };
  state.requests.push({ endpoint, ...data });
  if (endpoint === '/task-account') {
    if (data.action === 'login') {
      assert.equal(data.password, 'fixture-password');
      return { token: directorToken, authRole: 'admin', expiresAt, mustChange: data.loginId === 'fixture-initial' };
    }
    assert.equal(req.headers.authorization, 'Bearer ' + directorToken);
    assert.ok(['password', 'logout'].includes(data.action));
    return {};
  }
  assert.equal(data.app, 'task');
  if (endpoint === '/exchange') {
    assert.equal(data.staffId, staffId);
    assert.equal(data.code, bootstrapCode);
    assert.equal(state.consumed, false);
    state.consumed = true;
    return { token: personToken };
  }
  assert.equal(data.auth.token, authRole === 'teacher' ? personToken : directorToken);
  if (endpoint === '/staff-work-session') {
    if (data.action === 'status') return workStatus;
    assert.equal(data.action, 'login');
    assert.equal(data.pin, '1234');
    state.work = true;
    return { ...workStatus, active: true, workSession: workToken, attendance: {
      key: '__att__' + staffId + '|' + date, owner: staffId, record: { taskId: '__att__' + staffId, date }
    } };
  }
  if (authRole === 'teacher') assert.equal(data.auth.workSession, workToken);
  if (endpoint === '/roster') {
    assert.equal(data.action, 'get');
    const scoped = authRole === 'teacher' ? students.slice(0, 1) : students;
    return { roster: { students: scoped }, bookStudents: [assignment], bookOrderStudents: scoped };
  }
  if (endpoint === '/book-catalog') {
    if (data.action === 'review_approve') {
      assert.equal(authRole, 'admin');
      assert.equal(data.expectedRevision, 1);
      state.reviewed = true;
      return { book: { ...data, revision: 2, verificationStatus: 'verified', reviewMethod: 'admin' } };
    }
    assert.equal(data.action, 'list');
    const review = { bookId: 'fixture-review', title: '합성 국어 기록', publisherName: '동아', vendorName: '동아출판사', revision: 1 };
    return { books: state.reviewed ? [{ ...review, verificationStatus: 'verified' }] : [],
      reviewCandidates: state.reviewed ? [] : [{ ...review, verificationStatus: 'needs_review' }] };
  }
  if (['/book-add-request', '/book-edit-request'].includes(endpoint)) {
    const requests = endpoint === '/book-add-request' ? state.addRequests : state.editRequests;
    if (data.action === 'submit') {
      assert.equal(authRole, 'teacher');
      const request = { ...data, status: 'approval_waiting', requestKey: 'fixture-request' };
      requests.push(request);
      return { request };
    }
    assert.ok(['list', 'list_approved'].includes(data.action));
    return { requests: data.action === 'list_approved' ? [] : requests };
  }
  if (endpoint === '/book-order') {
    const deliveries = { create_internal: 'internal_book_v1', create_bound: 'bound_print_v1',
      create: data.vendorName === '쿠팡' ? 'manual_online_v1' : 'scheduled_batch_v1' };
    const delivery = deliveries[data.action];
    const task = { id: data.taskId, orderDelivery: delivery, orderIdentityVersion: 1 };
    if (delivery) {
      if (state.orders.some(row => row.taskId === data.taskId)) return { task, idempotent: true };
      const items = data.items || [{ title: data.title || '합성 내부교재', bookId: data.productCode, unitPrice: 4000, studentIds: data.studentIds }];
      items.forEach((item, index) => state.orders.push({
        ...item, orderDelivery: delivery, vendorName: data.vendorName || '내부', taskId: data.taskId, itemIndex: index,
        stage: data.action === 'create' ? 'order_waiting' : 'teacher_received', taskUpdatedAt: Date.now(), revision: 0,
        owner: staffId, teacherName: '합성교사', quantity: item.studentIds.length, students: students.filter(student => item.studentIds.includes(student.id))
      }));
      if (state.failCreateResponse) {
        state.failCreateResponse = false;
        return { ok: false, error: '합성 저장 응답 누락' };
      }
      return { task };
    }
    const matching = state.orders.filter(row => row.taskId === data.taskId);
    assert.ok(matching.length);
    assert.equal(data.expectedUpdatedAt, matching[0].taskUpdatedAt);
    if (data.action === 'cancel') {
      state.orders = state.orders.filter(row => row.taskId !== data.taskId);
      return { task: { ...task, deleted: true, orderCancelledAt: Date.now() } };
    }
    assert.equal(data.action, 'cancel_item');
    const row = matching.find(item => item.itemIndex === data.itemIndex);
    Object.assign(row, { stage: 'cancelled', orderCancelledAt: Date.now(), students: [] });
    return { cancellation: { taskId: data.taskId, itemIndex: data.itemIndex, cancelledAt: row.orderCancelledAt } };
  }
  if (endpoint === '/book-order-send') {
    assert.equal(authRole, 'admin');
    assert.equal(data.action, 'retry-rejected');
    return { results: [{ vendorName: '동아출판사', status: 'accepted' }] };
  }
  assert.equal(endpoint, '/book-issue');
  if (data.action === 'list') {
    if (state.failList) { state.failList = false; return { ok: false, error: '합성 조회 장애' }; }
    return { issues: state.issues, orders: state.orders.filter(row => authRole === 'admin' || row.owner === staffId) };
  }
  if (data.action === 'transition') {
    const issue = state.issues.find(item => item.assignmentId === data.assignmentId);
    assert.equal(data.revision, issue.revision);
    Object.assign(issue, { status: data.next === 'reissue' ? 'issued' : data.next, revision: issue.revision + 1, issuedAt: Date.now() });
    return { issue };
  }
  const row = state.orders.find(item => item.taskId === data.taskId && item.itemIndex === (data.itemIndex ?? 0));
  assert.ok(row, data.taskId);
  switch (data.action) {
    case 'manual_online_result':
      row.stage = data.result === 'completed' ? 'ordered' : 'order_failed';
      break;
    case 'order_transition':
      assert.equal(data.revision, row.revision);
      row.revision++;
      row.stage = data.next === 'receive' ? 'teacher_received' : 'student_handed';
      if (row.stage === 'student_handed') row.studentHandedAt = Date.now();
      break;
    case 'academy_transition':
      assert.equal(authRole, 'admin');
      row.academyRegisteredAt = Date.now();
      break;
    case 'order_price_set':
      assert.equal(row.canSetUnitPrice, true);
      row.unitPrice = data.unitPrice;
      row.canSetUnitPrice = false;
      break;
    case 'order_link':
      assert.equal(row.taskUpdatedAt, data.expectedUpdatedAt);
      Object.assign(row, { bookId: data.bookId, students: students.filter(student => data.studentIds.includes(student.id)),
        needsStudentLink: false, canLinkStudents: false });
      break;
    case 'order_cancel_ordered_students':
      assert.equal(data.vendorConfirmed, true);
      // 수령 전 취소도 같은 학생별 이력 DTO를 사용한다.
      /* falls through */
    case 'order_cancel_received_students':
      assert.ok(data.reason);
      row.cancelledStudents = row.students.filter(student => data.studentIds.includes(student.id)).map(student => ({
        ...student, cancelledAt: Date.now(), reason: data.reason, cancelledByName: '합성교사'
      }));
      row.students = row.students.filter(student => !data.studentIds.includes(student.id));
      row.quantity = row.students.length;
      if (!row.quantity) row.stage = 'cancelled';
      break;
    default: assert.fail('등록되지 않은 시험 호출 ' + data.action);
  }
  return {};
}

async function serve(state) {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    try {
      if (req.method === 'POST') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const reply = respond(state, req, pathname, JSON.parse(raw));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...reply }));
        return;
      }
      if (pathname === '/task/textbooks.json') {
        const original = JSON.parse(await readFile(path.join(root, 'task/textbooks.json')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...original, books: sampleBooks }));
        return;
      }
      const url = pathname === '/bookdesk/' ? '/bookdesk/index.html' : pathname;
      assert.match(url, /^\/(?:bookdesk\/[a-z0-9./-]+|task\/staff-work-session-core\.js)$/i);
      assert.ok(!url.includes('..'));
      let asset = await readFile(path.join(root, url));
      if (url === '/bookdesk/app.js') {
        // 로컬 HTTP 모의 API만 허용한다. 원본 앱의 운용 주소는 바꾸지 않는다.
        asset = String(asset).replace("'https://wb-sync.whdudwns33.workers.dev'", 'location.origin');
      }
      res.writeHead(200, {
        'Content-Type': mime[path.extname(url)] || 'application/octet-stream',
        'Content-Security-Policy': "connect-src 'self'",
        'Cache-Control': 'no-store'
      });
      res.end(asset);
    } catch (error) {
      state.rejected.push(error.message);
      res.writeHead(500);
      res.end('합성 시험 호출 실패');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, base: 'http://127.0.0.1:' + server.address().port };
}

async function walk(base, state, output, width, context) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', item => { if (item.type() === 'error') errors.push(item.text()); });
  page.on('dialog', dialog => dialog.accept(dialog.type() === 'prompt' ? '합성 사유' : undefined));
  const selector = value => page.locator(value);
  const click = value => selector(value).click();
  const act = value => click('[data-act="' + value + '"]');
  const visible = value => selector(value).waitFor({ state: 'visible' });
  const stage = value => selector('[data-persist-key="stage-' + value + '"]');
  const open = async details => {
    if (!await details.evaluate(element => element.open)) await details.locator(':scope > summary').click();
  };
  const screenshot = async name => {
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width + 'px 가로 넘침');
    await page.screenshot({ path: path.join(output, width + '-' + name + '.png') });
  };
  const waitAction = (endpoint, action) => page.waitForRequest(req => req.method() === 'POST' &&
    new URL(req.url()).pathname === endpoint && req.postDataJSON().action === action);
  const assertAction = async (endpoint, action, clickAction) => {
    const [request] = await Promise.all([waitAction(endpoint, action), clickAction()]);
    return request.postDataJSON();
  };
  const row = id => selector('[data-task="' + id + '"]').first().locator('xpath=ancestor::article[1]');
  const confirmOrder = () => act('bookorderconfirm');

  await page.goto(base + '/bookdesk/');
  await visible('#login-form');
  await screenshot('login');
  await selector('[name=loginId]').fill('fixture-initial');
  await selector('[name=password]').fill('fixture-password');
  await click('#login-form button');
  await visible('[name=currentPassword]');
  await selector('[name=currentPassword]').fill('fixture-password');
  await selector('[name=password]').fill('fixture-next-password');
  await selector('[name=confirmation]').fill('fixture-next-password');
  await assertAction('/task-account', 'password', () => click('#login-form button'));
  await visible('[name=loginId]');
  await selector('[name=loginId]').fill('fixture-director');
  await selector('[name=password]').fill('fixture-password');
  await click('#login-form button');
  await visible('[data-persist-key="stage-order_waiting"]');
  await screenshot('orders');

  const external = selector('[data-persist-key="book-order-external"]');
  await open(external);
  await selector('[data-external-publisher]').selectOption('동아');
  await selector('[data-external-book]').selectOption('__direct__');
  await selector('[data-external-title]').fill('합성 출판사 주문');
  await selector('[data-external-student][value="fixture-a"]').check();
  await selector('[data-external-unit-price]').fill('15000');
  await act('externalbookorder');
  await visible('[data-book-order-confirmation]');
  await screenshot('order-confirmation');
  const publisher = await assertAction('/book-order', 'create', confirmOrder);
  assert.equal(publisher.vendorName, '동아출판사');
  assert.deepEqual(publisher.items[0].studentIds, ['fixture-a']);
  await page.waitForFunction(() => !document.querySelector('#modalHost').open);
  await open(stage('order_waiting'));
  await row(publisher.taskId).getByText('발주 문구 보기').click();
  assert.match(await selector('#order-message').inputValue(), /합성 출판사 주문: 1권/);
  await page.keyboard.press('Escape');
  const cancelled = await assertAction('/book-order', 'cancel_item', () => row(publisher.taskId).getByText('주문취소', { exact: true }).click());
  assert.equal(cancelled.taskId, publisher.taskId);
  await open(selector('[data-persist-key="cancellations"]'));
  await selector('[data-persist-key="cancellations"]').getByText('합성 출판사 주문', { exact: true }).waitFor();

  await open(external);
  await selector('[data-external-publisher]').selectOption('__unlisted__');
  await selector('[data-external-book]').selectOption('__direct__');
  await selector('[data-external-title]').fill('합성 온라인 주문');
  await selector('[data-external-student][value="fixture-a"]').check();
  await selector('[data-external-unit-price]').fill('11000');
  await act('externalbookorder');
  const online = await assertAction('/book-order', 'create', confirmOrder);
  assert.equal(online.vendorName, '쿠팡');
  await open(stage('order_waiting'));
  const onlineResult = await assertAction('/book-issue', 'manual_online_result', () => row(online.taskId).getByText('쿠팡 주문완료', { exact: true }).click());
  assert.equal(onlineResult.result, 'completed');
  await open(stage('order_result'));
  await assertAction('/book-issue', 'order_transition', () => row(online.taskId).getByText('수령완료', { exact: true }).last().click());
  await open(stage('teacher_received'));
  await assertAction('/book-issue', 'order_transition', () => row(online.taskId).getByRole('button', { name: '배부완료' }).click());
  await open(stage('student_handed'));
  await assertAction('/book-issue', 'academy_transition', () => row(online.taskId).getByRole('button', { name: '아카등록완료' }).click());

  await open(stage('order_result'));
  await row('fixture-price').locator('[data-book-order-price-input]').fill('12000');
  assert.equal((await assertAction('/book-issue', 'order_price_set', () =>
    row('fixture-price').getByRole('button', { name: '금액 저장' }).click())).unitPrice, 12000);
  await row('fixture-link').getByRole('button', { name: '학생 연결' }).click();
  await selector('[data-order-link-student][value="fixture-a"]').check();
  await assertAction('/book-issue', 'order_link', () => act('bookorderlinksave'));
  await assertAction('/book-order-send', 'retry-rejected', () => act('bookorderretryrejected'));

  const history = selector('.book-order-history');
  await open(history);
  await selector('[data-book-order-history-title]').fill('합성 국어');
  await act('bookorderhistorysearch');
  await visible('.book-order-history-row');
  await act('bookcatalogreviewopen');
  await visible('[data-book-catalog-review-title]');
  await selector('[data-book-catalog-review-title]').fill('합성 국어 검증');
  await selector('[data-book-catalog-review-publisher]').fill('동아');
  await selector('[data-book-catalog-review-confirm]').check();
  await assertAction('/book-catalog', 'review_approve', () => act('bookcatalogreviewapprove'));
  await page.waitForFunction(() => !document.querySelector('#modalHost').open);

  state.failList = true;
  await act('bookissuerefresh');
  await page.getByText('합성 조회 장애', { exact: false }).waitFor();
  await act('bookissuerefresh');
  await visible('[data-persist-key="stage-order_waiting"]');
  await click('[data-route="catalog"]');
  if (!await selector('[data-id="fixture-book"][data-act="bkorder"]').isVisible()) {
    await selector('[data-book-search-input]').fill('합성 수학');
  }
  await selector('[data-id="fixture-book"][data-act="bkorder"]').click();
  await open(selector('#modalHost details.book-order-picker'));
  await selector('[data-order-student][value="fixture-a"]').check();
  await selector('[data-order-unit-price]').fill('10000');
  await act('bkordersubmit');
  await page.getByText('같은 교재 주문이 이미 진행 중인 학생', { exact: false }).waitFor();
  await page.keyboard.press('Escape');
  await selector('[data-act="bkselect"][data-id="fixture-book"]').check();
  await selector('[data-act="bkselect"][data-id="fixture-batch"]').check();
  await act('bkbatch');
  for (const id of ['fixture-book', 'fixture-batch']) {
    const price = selector('[data-order-unit-price][data-book="' + id + '"]');
    await price.fill('12500');
    await open(price.locator('xpath=ancestor::div[contains(@class,"book-order-price")]/following-sibling::details'));
    await selector('[data-order-student][data-book="' + id + '"][value="fixture-b"]').check();
  }
  await act('bkbatchsubmit');
  state.failCreateResponse = true;
  const batch = await assertAction('/book-order', 'create', confirmOrder);
  assert.equal(batch.items.length, 2);
  await page.getByText('합성 저장 응답 누락', { exact: false }).waitFor();
  const retried = await assertAction('/book-order', 'create', confirmOrder);
  assert.deepEqual(retried, batch);
  await page.waitForFunction(() => !document.querySelector('#modalHost').open);
  const cancelButton = selector('[data-act="bkcancelopen"][data-id="fixture-batch"]');
  await cancelButton.click();
  await assertAction('/book-order', 'cancel', () => act('bkcancel'));
  await page.waitForFunction(() => !document.querySelector('#modalHost').open);
  assert.equal(state.orders.some(row => row.taskId === batch.taskId), false);
  await screenshot('catalog');

  await click('[data-route="issues"]');
  await visible('.book-issue-card');
  await screenshot('issues');
  await assertAction('/book-issue', 'transition', () => selector('[data-act=bookissuetransition]').first().click());
  await assertAction('/task-account', 'logout', () => click('#logout'));
  await visible('#login-form');
  assert.equal(await selector('.book-order-row').count(), 0);

  await page.goto(base + '/bookdesk/?u=' + staffId + '#c=' + bootstrapCode);
  await assertAction('/exchange', undefined, () => click('#login-form button'));
  await visible('[name=pin]');
  assert.ok(!new URL(page.url()).hash);
  await selector('[name=pin]').fill('1234');
  await assertAction('/staff-work-session', 'login', () => click('#login-form button'));
  await visible('[data-persist-key="stage-order_waiting"]');
  assert.equal(await selector('[data-act="bookorderretryrejected"]').count(), 0);

  await open(selector('[data-persist-key="book-order-internal"]'));
  await open(selector('[data-persist-key="book-order-internal-vocabulary"]'));
  await selector('[data-internal-book-option][value="vocab_basic"]').check();
  await act('internalbookstudentopen');
  assert.equal(await selector('[data-internal-book-student][value="fixture-b"]').count(), 0);
  await selector('[data-internal-book-student][value="fixture-a"]').check();
  await act('internalbookstudentlinksave');
  await act('internalbookordersubmit');
  const internal = await assertAction('/book-order', 'create_internal', confirmOrder);
  assert.equal(internal.productCode, 'vocab_basic');
  assert.deepEqual(internal.studentIds, ['fixture-a']);

  await open(selector('[data-persist-key="book-order-bound"]'));
  await selector('[data-bound-book-option][value="pages_1_30"]').check();
  await act('boundbookstudentopen');
  await selector('[data-bound-book-title]').fill('합성 제본');
  await selector('[data-bound-book-student][value="fixture-a"]').check();
  await act('boundbookstudentlinksave');
  await act('boundbookordersubmit');
  const bound = await assertAction('/book-order', 'create_bound', confirmOrder);
  assert.equal(bound.productCode, 'pages_1_30');
  await open(stage('teacher_received'));
  await row(bound.taskId).getByRole('button', { name: '주문취소' }).click();
  await selector('[data-received-order-cancel-student][value="fixture-a"]').check();
  await selector('[data-received-order-cancel-reason]').fill('합성 수령 취소');
  await assertAction('/book-issue', 'order_cancel_received_students', () => act('bookorderreceivedcancelsave'));

  await click('[data-route="catalog"]');
  await act('baopen');
  await selector('#baTitle').fill('합성 추가 신청 교재');
  await assertAction('/book-add-request', 'submit', () => act('basubmit'));
  await selector('[data-book-search-input]').fill('합성 수학');
  await selector('[data-id="fixture-book"][data-act="beopen"]').click();
  await selector('#beTitle').fill('합성 수학 수정');
  await assertAction('/book-edit-request', 'submit', () => act('besubmit'));
  await page.waitForFunction(() => !document.querySelector('#modalHost').open);
  await click('#logout');
  await visible('#login-form');
  assert.equal(state.requests.some(item => item.endpoint === '/staff-work-session' && item.action === 'logout'), false);
  assert.deepEqual(errors, [], '콘솔과 JavaScript 오류');
  assert.deepEqual(state.rejected, [], '예상하지 못한 합성 요청');
  console.log(width + 'px: 관리자·직원 로그인, 주문 4종, 출고·수령·배부·아카·신청·취소, 가로 넘침 0, 콘솔 오류 0');
  await page.close();
}

async function main() {
  if (process.argv[2] === '--serve') {
    const state = fixture();
    const { base, server } = await serve(state);
    console.log(base + '/bookdesk/');
    console.log('관리자 fixture-director / fixture-password. 개인 링크 u=' + staffId + '#c=' + bootstrapCode + ', PIN 1234.');
    process.once('SIGINT', () => server.close());
    return;
  }
  const output = process.argv[2];
  if (!output || !process.env.PLAYWRIGHT_MODULE) throw new Error('PLAYWRIGHT_MODULE과 스크린샷 경로를 지정해 주세요');
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
  await mkdir(output, { recursive: true });
  const profile = await mkdtemp(path.join(tmpdir(), 'bookdesk-chrome-'));
  let browser;
  try {
    browser = await chromium.launchPersistentContext(profile, {
      channel: 'chrome', headless: true, args: ['--use-mock-keychain', '--password-store=basic']
    });
    const runner = async width => {
      const state = fixture();
      const { server, base } = await serve(state);
      try {
        // 운영 주소를 포함해 이 테스트의 로컬 서버 이외 주소에는 연결하지 않는다.
        await browser.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
        const makePage = { newPage: async () => {
          const page = await browser.newPage();
          await page.setViewportSize({ width, height: width === 375 ? 844 : 900 });
          page.setDefaultTimeout(6500);
          page.setDefaultNavigationTimeout(8000);
          return page;
        } };
        await walk(base, state, output, width, makePage);
      } catch (error) {
        console.error('마지막 합성 호출', state.requests.slice(-6).map(item => [item.endpoint, item.action]), state.rejected);
        throw error;
      } finally {
        await browser.unrouteAll({ behavior: 'wait' });
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await closed;
      }
    };
    for (const width of [375, 1280]) await runner(width);
  } finally {
    if (browser) await browser.close();
    await rm(profile, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
