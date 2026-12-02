'use strict';

const SYNC_URL = 'https://wb-sync.whdudwns33.workers.dev';
const SYNC_APP = 'task';
const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const uid = () => crypto.randomUUID();
const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' });
const ymd = date => localDate.format(date);
const today = () => ymd(new Date());
const isBearer = value => /^[a-f0-9]{64}$/.test(String(value || ''));

const params = new URLSearchParams(location.search);
const staffId = /^[A-Za-z0-9_-]{1,128}$/.test(params.get('u') || '') ? params.get('u') : '';
const personKey = 'wb_bookdesk_device_' + staffId;
const workKey = 'wb_bookdesk_work_' + staffId;
const lockKey = 'wb_bookdesk_lock_' + staffId;
const directorKey = 'wb_bookdesk_director';
const loginMessageKey = 'wb_bookdesk_login_message';
const inKakao = /KAKAOTALK/i.test(navigator.userAgent);
let bootstrapCode = staffId ? new URLSearchParams(location.hash.slice(1)).get('c') || '' : '';
function readStorage(storage, key) {
  try { return storage.getItem(key) || ''; } catch (_) { return ''; }
}
function writeStorage(storage, key, value) {
  try {
    if (value) storage.setItem(key, value);
    else storage.removeItem(key);
  } catch (_) { /* 저장소가 차단된 경우 이번 페이지에서만 로그인한다. */ }
}
function savedDirector() {
  try {
    const saved = JSON.parse(readStorage(sessionStorage, directorKey) || 'null');
    return saved && isBearer(saved.token) && saved.expiresAt > Date.now() &&
      ['admin', 'manager'].includes(saved.role) ? saved : null;
  } catch (_) { return null; }
}
const session = {
  staffId, isStaffLink: !!staffId, ready: false, role: '', name: '', expiresAt: 0,
  get isAdmin() { return this.ready && ['admin', 'manager'].includes(this.role); }
};
let director = staffId ? null : savedDirector();
let deviceToken = staffId ? readStorage(localStorage, personKey) : '';
if (!isBearer(deviceToken)) deviceToken = '';
let workToken = deviceToken ? readStorage(sessionStorage, workKey) : '';
if (!isBearer(workToken)) workToken = '';
let deviceLocked = !!readStorage(sessionStorage, lockKey);
let initialDirectorToken = '';
let staffWork = null;
let authBusy = false;
let authMessage = readStorage(sessionStorage, loginMessageKey);
writeStorage(sessionStorage, loginMessageKey, '');
let expiryTimer;
let leaving = false;
let route = 'orders';

function forgetAccount(error) {
  director = null;
  writeStorage(sessionStorage, directorKey, '');
  workToken = '';
  writeStorage(sessionStorage, workKey, '');
  if (!error || error.code !== 'STAFF_WORK_LOGIN_REQUIRED') {
    deviceToken = '';
    writeStorage(localStorage, personKey, '');
  }
}
function returnToLogin(message) {
  if (leaving) return;
  leaving = true;
  session.ready = false;
  closeModal();
  $('#view').replaceChildren();
  $('#account').hidden = $('#navigation').hidden = true;
  writeStorage(sessionStorage, loginMessageKey, message);
  location.reload();
}
function watchExpiry() {
  clearTimeout(expiryTimer);
  if (!session.expiresAt) return;
  const delay = Math.max(0, session.expiresAt - Date.now());
  expiryTimer = setTimeout(() => {
    forgetAccount(staffId ? { code: 'STAFF_WORK_LOGIN_REQUIRED' } : null);
    returnToLogin('로그인이 만료되었습니다. 다시 로그인해 주세요.');
  }, delay);
}

async function postJson(path, body, bearer) {
  const response = await fetch(SYNC_URL + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) },
    body: JSON.stringify(body),
    cache: 'no-store',
    keepalive: path === '/task-account' && body.action === 'logout',
    signal: AbortSignal.timeout(path === '/book-order-send' ? 90000 : 25000)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok !== true) {
    const error = new Error(data?.error || data?.message || 'HTTP ' + response.status);
    error.status = response.status;
    error.code = String(data?.code || data?.errorCode || data?.reason || '');
    error.current = data?.current || null;
    throw error;
  }
  return data;
}

const sync = {
  auth() {
    if (!session.ready) return null;
    if (staffId) return personAuth();
    return director ? { mode: 'task_director', token: director.token } : null;
  },
  async post(path, body) {
    if (!session.ready) throw new Error('로그인이 필요합니다');
    try {
      return await postJson(path, body);
    } catch (error) {
      if (error.status === 401 || ['STAFF_WORK_LOGIN_REQUIRED', 'PERSON_AUTH_REJECTED', 'PERSON_AUTH_REQUIRED',
        'TOKEN_REVOKED', 'SESSION_REVOKED', 'TOKEN_EXPIRED', 'SESSION_EXPIRED'].includes(error.code)) {
        forgetAccount(error);
        returnToLogin(error.message);
      }
      throw error;
    }
  }
};
function personAuth() {
  return { mode: 'person', id: staffId, token: deviceToken, ...(workToken ? { workSession: workToken } : {}) };
}
function enterBooks(role, name, expiresAt) {
  session.role = role;
  session.name = name;
  session.expiresAt = Number(expiresAt) || 0;
  session.ready = true;
  $('#account-name').textContent = name;
  $('#logout').textContent = staffId ? '잠금' : '로그아웃';
  watchExpiry();
  render();
  loadRoster();
  loadBooks();
  loadBookIssues(false);
}
async function checkStaffWork(action, pin) {
  const result = WBStaffWorkSessionCore.validateStatus(await postJson('/staff-work-session', {
    app: SYNC_APP, auth: personAuth(), action, ...(action === 'login' ? { pin } : {})
  }), staffId);
  staffWork = result;
  if (result.required) {
    if (!result.active || !Number.isFinite(Number(result.expiresAt)) || Number(result.expiresAt) <= Date.now()) {
      workToken = '';
      writeStorage(sessionStorage, workKey, '');
      if (action === 'login') throw new Error('출근 로그인이 완료되지 않았습니다');
      return;
    }
    if (action === 'login') {
      WBStaffWorkSessionCore.attendance(result.attendance, staffId);
      if (!isBearer(result.workSession)) throw new Error('출근 로그인 세션을 확인하지 못했습니다');
      workToken = result.workSession;
      writeStorage(sessionStorage, workKey, workToken);
    }
    if (!isBearer(workToken) || result.workDate !== today()) return;
  }
  enterBooks(result.authRole, result.staffName || '직원', result.required ? result.expiresAt : 0);
}
function scrubLink() {
  history.replaceState(null, '', location.pathname + (staffId ? '?u=' + encodeURIComponent(staffId) : ''));
}

function loginFields(action) {
  if (action === 'director') return `
    <label class="field"><span class="fl">아이디</span><input class="in" name="loginId" autocomplete="username" maxlength="64" autocapitalize="none" required></label>
    <label class="field"><span class="fl">비밀번호</span><input class="in" type="password" name="password" autocomplete="current-password" maxlength="128" required></label>`;
  if (action === 'password') return `
    <label class="field"><span class="fl">현재 비밀번호</span><input class="in" type="password" name="currentPassword" autocomplete="current-password" maxlength="128" required></label>
    <label class="field"><span class="fl">새 비밀번호 (8자 이상)</span><input class="in" type="password" name="password" autocomplete="new-password" minlength="8" maxlength="128" required></label>
    <label class="field"><span class="fl">새 비밀번호 확인</span><input class="in" type="password" name="confirmation" autocomplete="new-password" maxlength="128" required></label>`;
  if (action === 'pin' && staffWork.configured) return `
    <label class="field"><span class="fl">개인 비밀번호</span><input class="in" name="pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="current-password" required></label>`;
  return '';
}

function loginHtml() {
  let [action, title, help, label] = ['director', '관리자 로그인', '업무지시서에서 쓰는 관리자 계정으로 로그인하세요.', '로그인'];
  if (initialDirectorToken) [action, title, help, label] =
    ['password', '초기 비밀번호 변경', '새 비밀번호를 저장한 뒤 다시 로그인하세요.', '비밀번호 변경'];
  if (staffId) {
    if (inKakao) [action, title, help, label] = ['', '기본 브라우저에서 열기', '개인 링크를 Safari나 Chrome에서 열어 주세요.', ''];
    else if (bootstrapCode) [action, title, help, label] = ['connect', '개인 기기 연결', '업무지시서에서 발급한 개인 링크로 이 기기를 연결합니다.', '기기 연결'];
    else if (deviceToken && (!staffWork || deviceLocked)) [action, title, help, label] =
      ['status', '개인 기기 확인', '저장된 개인 연결의 상태를 확인합니다.', '기존 연결로 접속'];
    else if (deviceToken && staffWork && staffWork.required) [action, title, help, label] =
      ['pin', '출근 로그인', staffWork.configured ? '업무지시서의 개인 비밀번호 4자리를 입력하세요. 출근 기록은 두 화면에서 같이 사용합니다.' :
        '개인 비밀번호가 등록되지 않았습니다. 관리자에게 등록을 요청해 주세요.', staffWork.configured ? '출근 로그인' : ''];
    else [action, title, help, label] = ['', '개인 링크가 필요합니다', '업무지시서에서 발급한 개인 링크로 다시 열어 주세요.', ''];
  }
  return `<div class="login-layout">
    <section class="welcome">
      <img src="./icon.svg" width="52" height="52" alt="">
      <h1>책길</h1>
      <p>교재 주문부터 수령과 학생 배부까지 한곳에서 처리하세요.</p>
    </section>
    <section class="login-panel" aria-labelledby="login-title">
      <h2 id="login-title">${title}</h2>
      <p class="card-sub">${help}</p>
      ${label ? `<form id="login-form" data-action="${action}">
        ${loginFields(action)}
        <button class="btn btn-primary" type="submit"${authBusy ? ' disabled' : ''}>${label}</button>
        ${action === 'connect' && deviceToken ? '<button class="btn btn-ghost" type="submit" name="existing" value="1" formnovalidate>저장된 연결 사용</button>' : ''}
      </form>` : ''}
      <p id="login-error" class="login-error" role="alert">${esc(authMessage)}</p>
      ${!staffId && !initialDirectorToken ? '<p class="hint">직원은 업무지시서에서 발급한 책길 개인 링크로 열어 주세요.</p>' : ''}
    </section>
  </div>`;
}

async function signIn(event) {
  const form = event.target;
  if (form.id !== 'login-form') return;
  event.preventDefault();
  if (authBusy || leaving) return;
  const values = new FormData(form);
  const action = form.dataset.action;
  authBusy = true;
  authMessage = '';
  $('#login-error').textContent = '';
  form.querySelectorAll('button').forEach(button => { button.disabled = true; });
  try {
    if (action === 'director') {
      const data = await postJson('/task-account', { action: 'login', loginId: values.get('loginId').trim(), password: values.get('password') });
      if (!isBearer(data.token) || !['manager', 'admin'].includes(data.authRole) || !(Number(data.expiresAt) > Date.now())) {
        throw new Error('관리자 로그인 응답을 확인하지 못했습니다');
      }
      if (data.mustChange) initialDirectorToken = data.token;
      else {
        director = { token: data.token, role: data.authRole, expiresAt: Number(data.expiresAt) };
        writeStorage(sessionStorage, directorKey, JSON.stringify(director));
        enterBooks(director.role, director.role === 'manager' ? '관리 담당' : '관리자', director.expiresAt);
      }
    } else if (action === 'password') {
      if (values.get('password') !== values.get('confirmation')) throw new Error('새 비밀번호 확인이 일치하지 않습니다');
      await postJson('/task-account', { action: 'password', currentPassword: values.get('currentPassword'), password: values.get('password') }, initialDirectorToken);
      initialDirectorToken = '';
      authMessage = '비밀번호를 변경했습니다. 다시 로그인해 주세요.';
    } else if (action === 'connect' || action === 'status') {
      if (action === 'connect' && event.submitter?.name !== 'existing') {
        const data = await postJson('/exchange', { app: SYNC_APP, staffId, code: bootstrapCode, previousToken: deviceToken });
        if (!isBearer(data.token)) throw new Error('개인 기기 연결 응답을 확인하지 못했습니다');
        deviceToken = data.token;
        writeStorage(localStorage, personKey, deviceToken);
        workToken = '';
        writeStorage(sessionStorage, workKey, '');
      }
      bootstrapCode = '';
      scrubLink();
      deviceLocked = false;
      writeStorage(sessionStorage, lockKey, '');
      await checkStaffWork('status');
    } else if (action === 'pin') {
      const pin = values.get('pin');
      if (!WBStaffWorkSessionCore.validPin(pin)) throw new Error('개인 비밀번호 숫자 4자리를 입력해 주세요');
      await checkStaffWork('login', pin);
    }
  } catch (error) {
    if (staffId && !bootstrapCode && error.status === 401) forgetAccount(error);
    authMessage = error.message;
    if (form.isConnected) {
      $('#login-error').textContent = authMessage;
      if (action !== 'connect' && !(staffId && !deviceToken && !bootstrapCode)) {
        form.querySelectorAll('input[type="password"]').forEach(input => { input.value = ''; });
        return;
      }
    }
  } finally {
    authBusy = false;
    form.querySelectorAll('button').forEach(button => { button.disabled = false; });
  }
  if (!session.ready) render();
}

async function resumeLogin() {
  if (staffId) {
    // 주소에는 기기 연결 ID만 남기고 구형 토큰이나 다른 작업 링크는 받지 않는다.
    if (!bootstrapCode) scrubLink();
    if (!inKakao && !bootstrapCode && isBearer(deviceToken) && !deviceLocked) {
      try { await checkStaffWork('status'); }
      catch (error) {
        if (error.status === 401) forgetAccount(error);
        authMessage = error.message;
      }
    }
  } else if (director) {
    enterBooks(director.role, director.role === 'manager' ? '관리 담당' : '관리자', director.expiresAt);
  }
  if (!session.ready) render();
}

let rosterDb = null, rosterErr = '', rosterLoading = false;
let privateBookStudents = [], privateBookOrderStudents = [];
let rosterPromise = null;
let rosterQueuedRefresh = null;
function loadRoster(force) {
  if (rosterPromise) {
    if (!force) return rosterPromise;
    if (!rosterQueuedRefresh) rosterQueuedRefresh = rosterPromise.then(() => {
      rosterQueuedRefresh = null;
      return loadRoster(true);
    });
    return rosterQueuedRefresh;
  }
  const auth = sync.auth();
  if (!auth) return;
  rosterErr = '';
  rosterLoading = true;
  rosterPromise = sync.post('/roster', { app: SYNC_APP, auth, action: 'get' })
    .then(result => {
      if (!Array.isArray(result.roster?.students) || !Array.isArray(result.bookStudents) ||
          !Array.isArray(result.bookOrderStudents)) throw new Error('원생 데이터 형식을 확인해 주세요');
      rosterDb = { students: result.roster.students.map(student => ({
        id: student.id, name: student.name, school: student.school, grade: student.grade,
        start: student.start, end: student.end, reason: student.reason,
        phoneFather: String(student.phoneFather || '').replace(/\D/g, '').slice(-4),
        phoneMother: String(student.phoneMother || '').replace(/\D/g, '').slice(-4)
      })) };
      privateBookStudents = result.bookStudents;
      privateBookOrderStudents = result.bookOrderStudents;
      if (bookDb) bookDb.students = privateBookStudents.slice();
    })
    .catch(error => {
      rosterErr = error.message;
      rosterDb = null;
      privateBookStudents = [];
      privateBookOrderStudents = [];
      if (bookDb) bookDb.students = [];
    })
    .finally(() => {
      rosterPromise = null;
      rosterLoading = false;
      renderAfterSync();
    });
  return rosterPromise;
}
/** 학교 이름에서 확실히 확인되는 학교급만 반환한다. */
function schoolLevelLabel(school) {
  const value = String(school || '').normalize('NFKC').replace(/\s+/g, '');
  if (/(초등학교|초등|초교|초)$/.test(value)) return '초';
  if (/(중학교|중등|중교|중)$/.test(value)) return '중';
  if (/(고등학교|고등|고교|고)$/.test(value)) return '고';
  return '';
}

/** 원본 학년은 바꾸지 않고 화면 표시만 초4·중2·고1 형식으로 표준화한다. */
function schoolGradeDisplayLabel(school, grade) {
  const value = String(grade || '').normalize('NFKC').trim();
  if (!value) return '';
  const alreadyQualified = value.match(/^(초|중|고)(?:등)?\s*([1-6])(?:\s*학년)?$/);
  if (alreadyQualified) return alreadyQualified[1] + alreadyQualified[2];
  const numeric = value.match(/^([1-6])(?:\s*학년)?$/);
  if (!numeric) return value;
  const level = schoolLevelLabel(school);
  return level ? level + numeric[1] : value;
}
function studentDisplayGradeLabel(student, fallbackGrade) {
  return schoolGradeDisplayLabel(student && student.school,
    (student && student.grade) || fallbackGrade || '');
}

function staffStudentCompactLabel(student, fallbackName, fallbackGrade) {
  const name = String((student && student.name) || fallbackName || '학생 정보 확인 필요').trim();
  const grade = studentDisplayGradeLabel(student, fallbackGrade);
  return [name, grade].filter(Boolean).join(' ');
}
function rosterStudentTransition(student) {
  const match = String(student && student.reason || '').match(/^(휴원|퇴원)\s+(\d{4}-\d{2}-\d{2})(?:\s|$)/);
  if (!match) return null;
  return { type: match[1] === '휴원' ? 'leave' : 'withdrawal', label: match[1], effectiveDate: match[2] };
}
function rosterIdentityPart(value, fallback) {
  const normalized = String(value || '').normalize('NFKC').trim();
  return normalized || fallback;
}
function rosterParentContactSuffix(student) {
  const siblings = ((rosterDb && rosterDb.students) || []).filter(row => row && row.id !== student.id &&
    rosterIdentityPart(row.name, '') === rosterIdentityPart(student.name, '') &&
    rosterIdentityPart(row.school, '') === rosterIdentityPart(student.school, '') &&
    rosterIdentityPart(row.grade, '') === rosterIdentityPart(student.grade, ''));
  if (!siblings.length) return '';
  const contacts = [['부', student.phoneFather], ['모', student.phoneMother]].map(item => {
    const digits = String(item[1] || '').replace(/\D/g, '');
    return digits ? item[0] + ' 끝 ' + digits.slice(-4) : '';
  }).filter(Boolean);
  return contacts.length ? ' · ' + contacts.join(' · ') : '';
}
function rosterStudentIdentityLabel(student) {
  return rosterIdentityPart(student && student.name, '이름 미입력') + ' · ' +
    rosterIdentityPart(student && student.school, '학교 미입력') + ' · ' +
    rosterIdentityPart(student && student.grade, '학년 미입력') + rosterParentContactSuffix(student || {});
}

const detailsState = new Map();
const pageTitles = {
  orders: ['교재 주문', '교재를 주문하고 배송, 수령, 학생 배부 현황을 확인하세요.'],
  catalog: ['외부교재 목록', '교재 목차와 진도를 확인하고 교재 추가·수정을 신청하세요.'],
  issues: ['학생별 출고', '학생에게 배정된 교재의 준비, 출고, 인계를 확인하세요.']
};
function render() {
  if (leaving) return;
  const view = $('#view');
  $('#navigation').hidden = $('#account').hidden = !session.ready;
  view.removeAttribute('aria-busy');
  if (!session.ready) {
    view.innerHTML = loginHtml();
    return;
  }
  const [title, description] = pageTitles[route];
  view.querySelectorAll('details[data-persist-key]').forEach(details => {
    detailsState.set(details.dataset.persistKey, details.open);
  });
  const focused = view.contains(document.activeElement) ? document.activeElement : null;
  const focusAction = focused?.dataset.act;
  const focusKey = focused?.dataset.key || focused?.dataset.id || '';
  view.innerHTML = '<header class="page-title"><h1 tabindex="-1">' + title + '</h1><p>' + description + '</p></header>' + viewBooks();
  view.querySelectorAll('details[data-persist-key]').forEach(details => {
    if (detailsState.has(details.dataset.persistKey)) details.open = detailsState.get(details.dataset.persistKey);
  });
  document.querySelectorAll('#navigation [data-route]').forEach(button => {
    if (button.dataset.route === route) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (route === 'catalog') {
    applyBookSearch(bookSearchQuery);
    restoreBookToggleFocus();
  }
  if (route === 'issues') {
    applyBookIssueSearch(bookIssueSearchQuery);
    restoreBookIssueFocus();
  }
  if (focusAction && document.activeElement === document.body) {
    const match = Array.from(view.querySelectorAll('button[data-act]')).find(button =>
      button.dataset.act === focusAction && (button.dataset.key || button.dataset.id || '') === focusKey);
    match?.focus({ preventScroll: true });
  }
}

let renderPending = false, renderFrame = 0;
function renderAfterSync() {
  renderPending = true;
  if (renderFrame) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = 0;
    if ($('#view').contains(document.activeElement) && document.activeElement.matches('input, textarea, select')) return;
    renderPending = false;
    render();
  });
}
document.addEventListener('focusout', () => {
  if (renderPending) renderAfterSync();
});

let toastTimer;
function toast(message) {
  const dialogStatus = $('#modalHost[open] .modal-status');
  if (dialogStatus) {
    dialogStatus.textContent = message;
    return;
  }
  const target = $('#toast');
  target.textContent = message;
  target.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => target.classList.remove('on'), 3000);
}

function modal(title, body, footer) {
  if (!session.ready) return;
  const dialog = $('#modalHost');
  dialog.innerHTML = '<header class="between mb14"><h2 id="modal-title">' + esc(title) + '</h2>' +
    '<button type="button" class="btn btn-sm btn-ghost" data-act="closemodal" autofocus>닫기</button></header>' +
    body + (footer || '') + '<div class="modal-status" role="status"></div>';
  if (!dialog.open) dialog.showModal();
  else dialog.querySelector('[autofocus]').focus();
}
function closeModal() {
  const dialog = $('#modalHost');
  dialog.close();
  dialog.removeAttribute('aria-busy');
  dialog.replaceChildren();
}
function dismissModal() {
  if (bookOrderConfirmationSubmitting) return;
  if (pendingBookOrderConfirmation && cancelBookOrderFinalConfirmation()) return;
  closeModal();
}
$('#modalHost').addEventListener('cancel', event => {
  event.preventDefault();
  dismissModal();
});
document.addEventListener('submit', signIn);
document.addEventListener('click', event => {
  const el = event.target.closest('[data-route], [data-act="closemodal"]');
  if (el?.matches('.brand')) event.preventDefault();
  if (!el || !session.ready) return;
  if (el.dataset.act === 'closemodal') dismissModal();
  else if (Object.hasOwn(pageTitles, el.dataset.route) && route !== el.dataset.route) {
    route = el.dataset.route;
    render();
    window.scrollTo(0, 0);
    $('#view h1').focus({ preventScroll: true });
  }
});
$('#logout').addEventListener('click', async event => {
  if (!session.ready) return;
  event.currentTarget.disabled = true;
  if (staffId) {
    deviceLocked = true;
    writeStorage(sessionStorage, lockKey, '1');
    forgetAccount({ code: 'STAFF_WORK_LOGIN_REQUIRED' });
  } else {
    const token = director?.token;
    forgetAccount();
    if (token) void postJson('/task-account', { action: 'logout' }, token).catch(() => {});
  }
  returnToLogin('');
});

window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});

function studentSchoolGradeDetailLabel(student, fallbackGrade) {
  const school = String(student && student.school || '').trim();
  const grade = studentDisplayGradeLabel(student, fallbackGrade);
  return [school, grade].filter(Boolean).join(' · ');
}

resumeLogin();
