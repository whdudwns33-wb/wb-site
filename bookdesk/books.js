'use strict';

const EXTERNAL_PUBLISHER_UNLISTED = '__unlisted__';
const EXTERNAL_BOOK_DIRECT = '__direct__';
const EXTERNAL_BOOK_PUBLISHERS = [
  ['천재교육', '천재출판사'], ['디딤돌', '천재출판사'], ['YBM', '천재출판사'],
  ['길벗스쿨', '천재출판사'], ['와칭국어', '천재출판사'],
  ['미래앤', '동아출판사'], ['동아', '동아출판사'], ['지학사', '동아출판사'],
  ['입시플라이', '동아출판사'], ['능률', '동아출판사'], ['백발백중', '동아출판사'],
  ['개념원리', '동아출판사'], ['RPM', '동아출판사'],
  ['비상', '청암출판사'], ['세듀', '청암출판사'], ['수경', '청암출판사'],
  ['메가스터디', '청암출판사'], ['교학사', '청암출판사'], ['다락원', '청암출판사'],
  ['이투스', '상형출판사'], ['마더텅', '상형출판사']
].map(row => ({ publisherName: row[0], vendorName: row[1] }));
function emptyExternalBookDraft() {
  return { publisherValue: '', publisherName: '', vendorName: '', bookValue: '', bookId: '',
    title: '', studentIds: [], unitPrice: '', taskId: '' };
}
let completedBookCatalog = [], completedBookCatalogReviewCandidates = [];
let completedBookCatalogLoaded = false, completedBookCatalogLoading = false, completedBookCatalogError = '';
let completedBookCatalogLoadPromise = null, completedBookCatalogPendingRefreshTimer = null;
let completedBookCatalogReloadQueued = false;
const completedBookCatalogScheduledPendingIds = new Set();
let bookCatalogReviewTarget = null, bookCatalogReviewSubmitting = false;
let externalBookDraft = emptyExternalBookDraft(), externalBookSubmitting = false;
const INTERNAL_BOOK_OPTIONS = [
  { family: 'reading', productCode: 'reading_bisang', label: '비상', price: 23000, maxVolume: 8 },
  { family: 'reading', productCode: 'reading_advanced', label: '심화', price: 19000, maxVolume: 12 },
  { family: 'reading', productCode: 'reading_application', label: '응용', price: 19000, maxVolume: 12 },
  { family: 'reading', productCode: 'reading_intro', label: '입문', price: 19000, maxVolume: 8 },
  { family: 'reading', productCode: 'reading_top', label: '최상', price: 23000, maxVolume: 8 },
  { family: 'reading', productCode: 'reading_essential', label: '필수', price: 19000, maxVolume: 12 },
  { family: 'logic', productCode: 'logic_preparatory', label: '예비', price: 18000, maxVolume: 6 },
  { family: 'logic', productCode: 'logic_basic', label: '기본', price: 24000, maxVolume: 12, volumePrices: { 3: 26000 } },
  { family: 'logic', productCode: 'logic_leap', label: '도약', price: 24000, maxVolume: 12, volumePrices: { 1: 28000, 2: 28000, 3: 28000, 6: 28000, 8: 28000 } },
  { family: 'logic', productCode: 'logic_growth', label: '성장', price: 24000, maxVolume: 12, volumePrices: { 4: 26000 } },
  { family: 'vocabulary', productCode: 'vocab_stage_1', label: '1단계', price: 12500 },
  { family: 'vocabulary', productCode: 'vocab_stage_2', label: '2단계', price: 12500 },
  { family: 'vocabulary', productCode: 'vocab_stage_3', label: '3단계', price: 12500 },
  { family: 'vocabulary', productCode: 'vocab_stage_4', label: '4단계', price: 12500 },
  { family: 'vocabulary', productCode: 'vocab_stage_5', label: '5단계', price: 12500 },
  { family: 'vocabulary', productCode: 'vocab_stage_6', label: '6단계', price: 12500 },
  { family: 'vocabulary', productCode: 'vocab_basic', label: '기본', price: 12000 },
  { family: 'vocabulary', productCode: 'vocab_skill', label: '실력', price: 13000 },
  { family: 'vocabulary', productCode: 'vocab_middle', label: '중등', price: 14500 },
  { family: 'vocabulary', productCode: 'vocab_high', label: '고등', price: 16000 },
  { family: 'vocabulary', productCode: 'vocab_hanja_1', label: '한자1단계', price: 12000 },
  { family: 'vocabulary', productCode: 'vocab_hanja_2', label: '한자2단계', price: 12000 },
  { family: 'vocabulary', productCode: 'vocab_hanja_3', label: '한자3단계', price: 12000 },
  { family: 'vocabulary', productCode: 'vocab_hanja_4', label: '한자4단계', price: 12000 },
  { family: 'studyforce', productCode: 'studyforce_bound', label: '제본', price: 6000 },
  { family: 'studyforce', productCode: 'studyforce_passage_notes', label: '지문정리노트', price: 10000 }
];
let internalBookOptionCode = '', internalBookVolume = '', internalBookDraft = null, internalBookSubmitting = false;
const BOUND_BOOK_OPTIONS = [
  { productCode: 'pages_1_30', label: '1~30 장 - 4,000원', price: 4000 },
  { productCode: 'pages_31_60', label: '31~60 장 - 7,000원', price: 7000 },
  { productCode: 'pages_61_90', label: '61~90 장 - 9,000원', price: 9000 },
  { productCode: 'exam_upto_30', label: '시험대비 (30장 이하) - 9,000원', price: 9000 },
  { productCode: 'exam_over_30', label: '시험대비 (31장 이상) - 15,000원', price: 15000 }
];
let boundBookDraft = null;
let bookOrderRetryBusy = false, bookOrderRetryMessage = '';
let bookIssueRows = [], bookOrderRows = [], bookIssueLoaded = false, bookIssueLoading = false, bookIssueError = '';
let bookIssueFilter = 'all', bookIssueSearchQuery = '', bookIssueRestoreFocus = null;
let boundBookOptionCode = '', boundBookSubmitting = false;
let pendingBookOrderConfirmation = null, bookOrderConfirmationSubmitting = false;
let bookOrderHistoryTeacherId = '', bookOrderHistoryQueriedTeacherId = '';
let bookOrderHistoryTitleQuery = '', bookOrderHistoryQueriedTitleQuery = '', bookOrderHistorySearched = false;

/* ── 교재 DB ──
 * 공개 가능한 교재·거래처만 정적 파일에 두고, 학생별 진도는 인증 서버에서 받는다.
 * 학생별 현재 위치(◀)와 남은 분량·예상 소요를 함께 보여준다.
 *
 * 새 교재/기존 교재 수정은 선생님이 앱에서 신청하면(book-add-request.js,
 * book-edit-request.js) 원장 승인 후 여기 병합된다. textbooks.json 자체는 정적
 * 파일이라 배포 없이는 못 고치므로, 승인된 신청만 따로 서버에서 읽어와(list_approved)
 * bookDb.books에 얹는다 — 배포를 기다리지 않고 바로 목록에 나타나는 이유가 이것이다.
 * 항상 추가 → 수정 순서로 덮어써야 새로 추가된 책(ADD..) 위에 수정도 먹는다. */
let bookDb = null, bookDbErr = '', bookDbLoading = false;
const bookOpen = new Set();
function loadBooks() {
  if (bookDbLoading || !session.ready) return;
  bookDbLoading = true;
  bookDbErr = '';
  fetch('../task/textbooks.json', { cache: 'no-store' })
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(d => {
      d.students = privateBookStudents.slice();
      bookDb = d;
      bookDbLoading = false;
      mergeCompletedBookCatalog();
      applyBookOverlays();
      renderAfterSync();
      loadApprovedBookAdditions(false);
      loadApprovedBookEdits(false);
      loadCompletedBookCatalog(false);
    })
    .catch(e => { bookDbErr = String(e); renderAfterSync(); })
    .finally(() => { bookDbLoading = false; });
}

function applyBookOverlays() { mergeBookAdditions(); mergeBookEdits(); }

function completedBookCatalogDto(row) {
  const source = row && typeof row === 'object' ? row : {};
  const hasSelectedPublisher = Object.prototype.hasOwnProperty.call(source, 'selectedPublisherName');
  return {
    bookId: String(source.bookId || source.id || '').trim(),
    title: String(source.title || '').trim(),
    publisherName: String(source.publisherName || '').trim(),
    selectedPublisherName: String(hasSelectedPublisher ? source.selectedPublisherName || '' : source.publisherName || '').trim(),
    vendorName: String(source.vendorName || '').trim(),
    completedAt: Number(source.completedAt) || 0,
    verificationStatus: String(source.verificationStatus || '').trim().toLocaleLowerCase('en-US'),
    sourceUrls: Array.isArray(source.sourceUrls) ? source.sourceUrls.map(value => String(value || '')).filter(Boolean) : [],
    verifiedAt: Number(source.verifiedAt) || 0,
    revision: Number(source.revision),
    reviewMethod: String(source.reviewMethod || ''),
    reviewedAt: Number(source.reviewedAt) || 0
  };
}

function mergeCompletedBookCatalog() {
  if (!bookDb || !Array.isArray(completedBookCatalog)) return;
  if (!Array.isArray(bookDb.books)) bookDb.books = [];
  const verifiedRows = completedBookCatalog.filter(row => row && row.verificationStatus === 'verified' && row.bookId && row.title);
  const verifiedIds = new Set(verifiedRows.map(row => String(row.bookId)));
  bookDb.books = bookDb.books.filter(book => book && (book.source !== 'completed' || verifiedIds.has(String(book.id || ''))));
  const byId = new Map(bookDb.books.map(book => [String(book.id || ''), book]));
  verifiedRows.forEach(row => {
    const id = String(row && (row.bookId || row.id) || '').trim();
    const title = String(row && row.title || '').trim();
    if (!id || !title) return;
    const existing = byId.get(id);
    if (existing) {
      if (existing.source === 'completed') {
        existing.title = title;
        existing.publisherName = String(row.publisherName || '');
        existing.selectedPublisherName = String(row.selectedPublisherName || '');
        existing.vendor = String(row.vendorName || '');
        existing.verificationStatus = 'verified';
      } else {
        if (!existing.publisherName && row.publisherName) existing.publisherName = String(row.publisherName);
        if (!existing.selectedPublisherName && row.selectedPublisherName) existing.selectedPublisherName = String(row.selectedPublisherName);
        if (!existing.vendor && row.vendorName) existing.vendor = String(row.vendorName);
      }
      return;
    }
    const book = {
      id, title, publisherName: String(row.publisherName || ''),
      selectedPublisherName: String(row.selectedPublisherName || ''), vendor: String(row.vendorName || ''),
      verificationStatus: 'verified', subject: '', level: '', units: [], note: '', source: 'completed'
    };
    bookDb.books.push(book);
    byId.set(id, book);
  });
}

const COMPLETED_BOOK_CATALOG_PENDING_REFRESH_MS = 12500;
function scheduleCompletedBookCatalogPendingRefresh() {
  const pendingIds = completedBookCatalogReviewCandidates.filter(row =>
    row && row.bookId && row.verificationStatus === 'pending').map(row => String(row.bookId));
  const newIds = pendingIds.filter(id => !completedBookCatalogScheduledPendingIds.has(id));
  if (!newIds.length) return;
  newIds.forEach(id => completedBookCatalogScheduledPendingIds.add(id));
  if (completedBookCatalogPendingRefreshTimer) clearTimeout(completedBookCatalogPendingRefreshTimer);
  completedBookCatalogPendingRefreshTimer = setTimeout(() => {
    completedBookCatalogPendingRefreshTimer = null;
    loadCompletedBookCatalog(true);
  }, COMPLETED_BOOK_CATALOG_PENDING_REFRESH_MS);
}

async function loadCompletedBookCatalog(force) {
  if (completedBookCatalogLoading) {
    const activeRequest = completedBookCatalogLoadPromise;
    if (!force) return activeRequest;
    completedBookCatalogReloadQueued = true;
    if (activeRequest) await activeRequest;
    if (completedBookCatalogReloadQueued) {
      completedBookCatalogReloadQueued = false;
      return loadCompletedBookCatalog(true);
    }
    return completedBookCatalogLoadPromise;
  }
  if (completedBookCatalogLoaded && !force) return;
  const auth = sync.auth();
  if (!auth) { completedBookCatalogLoaded = true; return; }
  completedBookCatalogLoading = true;
  completedBookCatalogError = '';
  renderAfterSync();
  const request = (async () => {
    try {
      const result = await sync.post('/book-catalog', { app: SYNC_APP, auth: auth, action: 'list' });
      const verifiedRows = Array.isArray(result.books) ? result.books : Array.isArray(result.catalog) ? result.catalog : [];
      const reviewRows = Array.isArray(result.reviewCandidates) ? result.reviewCandidates : [];
      completedBookCatalog = verifiedRows.map(completedBookCatalogDto)
        .filter(row => row.bookId && row.title && row.verificationStatus === 'verified');
      completedBookCatalogReviewCandidates = reviewRows.map(completedBookCatalogDto)
        .filter(row => row.bookId && row.verificationStatus !== 'verified');
      completedBookCatalogLoaded = true;
      mergeCompletedBookCatalog();
      scheduleCompletedBookCatalogPendingRefresh();
    } catch (error) {
      completedBookCatalogError = String(error && error.message || error || '완료 외부교재DB를 불러오지 못했습니다');
      completedBookCatalogLoaded = true;
    } finally {
      completedBookCatalogLoading = false;
      renderAfterSync();
    }
  })();
  completedBookCatalogLoadPromise = request;
  try {
    return await request;
  } finally {
    if (completedBookCatalogLoadPromise === request) completedBookCatalogLoadPromise = null;
  }
}

function currentBookCatalogOverlays(rows) {
  const resetAt = Date.parse(String(bookDb && bookDb.catalogResetAt || ''));
  if (!Number.isFinite(resetAt)) return Array.isArray(rows) ? rows : [];
  return (Array.isArray(rows) ? rows : []).filter(row => Number(row && row.updatedAt) >= resetAt);
}

let approvedBookAdditions = null;
let approvedBookAdditionsLoaded = false;
let approvedBookAdditionsLoading = false;
let approvedBookAdditionsError = '';

/** 승인된 신청을 bookDb.books에 얹는다 — 이미 있는 id는 건너뛰어 중복을 막는다 */
function mergeBookAdditions() {
  if (!bookDb || !approvedBookAdditions) return;
  const existingIds = new Set((bookDb.books || []).map(b => b.id));
  currentBookCatalogOverlays(approvedBookAdditions).forEach(a => {
    if (existingIds.has(a.bookId)) return;
    bookDb.books.push({
      id: a.bookId, title: a.title, subject: a.subject || '', level: a.level || '',
      verify: false, note: a.note || '', units: a.units || [],
      vendor: a.vendorName || '', addedBy: a.owner, source: 'added'
    });
    existingIds.add(a.bookId);
  });
}

async function loadApprovedBookAdditions(force) {
  if (approvedBookAdditionsLoading || (approvedBookAdditionsLoaded && !force)) return;
  const auth = sync.auth();
  if (!auth) { approvedBookAdditionsLoaded = true; return; }
  approvedBookAdditionsLoading = true;
  approvedBookAdditionsError = '';
  try {
    const result = await sync.post('/book-add-request', { app: SYNC_APP, auth: auth, action: 'list_approved', limit: 300 });
    approvedBookAdditions = result.books || [];
    approvedBookAdditionsLoaded = true;
    applyBookOverlays();
  } catch (error) {
    approvedBookAdditions = approvedBookAdditions || [];
    approvedBookAdditionsLoaded = false;
    approvedBookAdditionsError = String(error && error.message || error || '승인 교재 불러오기 실패');
  } finally {
    approvedBookAdditionsLoading = false;
    renderAfterSync();
  }
}

let approvedBookEdits = null;
let approvedBookEditsLoaded = false;
let approvedBookEditsLoading = false;
let approvedBookEditsError = '';

/** 승인된 수정을 대상 책 위에 그대로 덮어쓴다(최종 상태 스냅샷) — 대상이 아직 없으면(오탈자 등) 건너뛴다 */
function mergeBookEdits() {
  if (!bookDb || !approvedBookEdits) return;
  const byId = new Map((bookDb.books || []).map(b => [b.id, b]));
  currentBookCatalogOverlays(approvedBookEdits).forEach(e => {
    const b = byId.get(e.bookId);
    if (!b) return;
    b.title = e.title;
    b.subject = e.subject || '';
    b.level = e.level || '';
    b.vendor = e.vendorName || '';
    b.units = e.units || [];
    b.note = e.note || '';
    b.editedBy = e.owner;
  });
}

async function loadApprovedBookEdits(force) {
  if (approvedBookEditsLoading || (approvedBookEditsLoaded && !force)) return;
  const auth = sync.auth();
  if (!auth) { approvedBookEditsLoaded = true; return; }
  approvedBookEditsLoading = true;
  approvedBookEditsError = '';
  try {
    const result = await sync.post('/book-edit-request', { app: SYNC_APP, auth: auth, action: 'list_approved', limit: 300 });
    approvedBookEdits = result.edits || [];
    approvedBookEditsLoaded = true;
    applyBookOverlays();
  } catch (error) {
    approvedBookEdits = approvedBookEdits || [];
    approvedBookEditsLoaded = false;
    approvedBookEditsError = String(error && error.message || error || '교재 분류 불러오기 실패');
  } finally {
    approvedBookEditsLoading = false;
    renderAfterSync();
  }
}

/** 목차 텍스트 ↔ units[] 변환 — 대단원 이름은 한 줄, 소단원은 앞에 "- "를 붙인다.
 *  기존 다단원 교재(Ⅰ장/Ⅱ장 등)도 그대로 불러와 고칠 수 있게 하는 왕복 변환. */
function unitsToText(units) {
  return (units || []).map(u => u.name + (u.sections && u.sections.length ? '\n' + u.sections.map(s => '- ' + s).join('\n') : '')).join('\n');
}
function textToUnits(text) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  const units = [];
  lines.forEach(line => {
    if (line.startsWith('- ')) {
      if (!units.length) units.push({ name: '목차', sections: [] });
      units[units.length - 1].sections.push(line.slice(2).trim());
    } else {
      units.push({ name: line, sections: [] });
    }
  });
  return units;
}

function bookStudents(bookId) {
  return ((bookDb && bookDb.students) || []).filter(s => s.bookId === bookId);
}
function flatSections(b) {
  const out = [];
  (b.units || []).forEach(u => (u.sections || []).forEach(sec => out.push({ unit: u.name, sec: sec })));
  return out;
}
function posOf(b, at) {
  if (!at) return -1;
  const f = flatSections(b);
  for (let i = 0; i < f.length; i++) if (f[i].sec.includes(at) || at.includes(f[i].sec)) return i;
  return -1;
}

/** 거래처 카드 접기 상태 — 기본은 펼침, 닫은 것만 이 집합에 담는다 */
const vendorClosed = new Set();
const seriesExpansion = new Map();
const UNASSIGNED_VENDOR_KEY = '__unassigned__';
const OTHER_BOOK_SERIES = '기타·개별 교재';
let bookSearchQuery = '';
let bookToggleFocus = null;

function rememberBookToggleFocus(el) {
  bookToggleFocus = { act: el.dataset.act, key: el.dataset.key };
}
function restoreBookToggleFocus() {
  const saved = bookToggleFocus;
  bookToggleFocus = null;
  if (!saved) return;
  const target = Array.from(document.querySelectorAll('[data-act="' + saved.act + '"]'))
    .find(button => button.dataset.key === saved.key);
  if (target) target.focus({ preventScroll: true });
}

/** 시리즈는 주문 데이터가 아닌 표시용 파생값이다. 확실한 이름만 묶고 나머지는 추정하지 않는다. */
function bookSeriesName(book) {
  const explicit = String(book && book.series || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (explicit) return explicit;
  const title = String(book && book.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const rules = [
    [/^팩토\s*사고력(?:\s|$)/i, '팩토사고력'],
    [/^독해창\s+비상[12](?:\s|$)/, '독해창'],
    [/^논리와 상상\s+(?:기본|도약)\d+(?:\s|$)/, '논리와 상상'],
    [/^개념원리(?:\s|$)/, '개념원리'],
    [/^수학의 바이블(?:\s|$)/, '수학의 바이블'],
    [/^라이트쎈(?:\s|$)/, '라이트쎈'],
    [/^RPM(?:\s|$)/i, 'RPM'],
    [/^우공비 비문학 독해(?:\s|$)/, '우공비 비문학 독해']
  ];
  const found = rules.find(rule => rule[0].test(title));
  return found ? found[1] : OTHER_BOOK_SERIES;
}

function groupBooksBySeries(books) {
  const groups = new Map();
  (books || []).forEach(book => {
    const name = bookSeriesName(book);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(book);
  });
  return Array.from(groups, ([name, items]) => ({ name, books: items })).sort((a, b) =>
    a.name === OTHER_BOOK_SERIES ? 1 : b.name === OTHER_BOOK_SERIES ? -1 : 0);
}

function normalizeBookSearch(value) {
  return String(value || '').normalize('NFKC').toLocaleLowerCase('ko').replace(/\s+/g, ' ').trim();
}
/** 주문·문자 설정용 기존 식별값은 유지하고 주문처 이름만 화면에서 바꾼다. */
function bookVendorDisplayName(vendor) {
  const configured = vendor && typeof vendor === 'object' ? vendor.displayName : '';
  const name = String(configured || (vendor && typeof vendor === 'object' ? vendor.name : vendor) || '').trim();
  return name.replace(/출판사$/, '총판');
}
function bookSearchText(book, vendorName, seriesName) {
  return normalizeBookSearch([
    book && book.title, book && book.subject, book && book.level,
    vendorName, bookVendorDisplayName(vendorName), seriesName
  ].filter(Boolean).join(' '));
}
function bookSearchMatches(text, query) {
  const haystack = normalizeBookSearch(text);
  return normalizeBookSearch(query).split(' ').filter(Boolean).every(term => haystack.includes(term));
}
function booksOutsideSearch(books, vendorName, query) {
  if (!normalizeBookSearch(query)) return 0;
  return (books || []).filter(book => !bookSearchMatches(
    bookSearchText(book, vendorName, bookSeriesName(book)), query
  )).length;
}
function updateBookBatchOutsideSearch(vendor, hasQuery) {
  const outside = hasQuery
    ? vendor.querySelectorAll('[data-book-entry][data-book-selected="true"][hidden]').length
    : 0;
  const note = vendor.querySelector('[data-book-batch-outside]');
  if (note) {
    note.hidden = outside === 0;
    note.textContent = outside ? ' · 검색 밖 ' + outside + '권 포함' : '';
  }
  return outside;
}

/** 검색은 DOM 표시만 바꾼다. 기존 접기·선택·주문 상태는 건드리지 않는다. */
function applyBookSearch(value) {
  bookSearchQuery = String(value || '').slice(0, 120);
  const hasQuery = !!normalizeBookSearch(bookSearchQuery);
  let shown = 0;
  document.querySelectorAll('[data-book-series]').forEach(series => {
    let count = 0;
    series.querySelectorAll('[data-book-entry]').forEach(entry => {
      const matched = bookSearchMatches(entry.dataset.bookSearch, bookSearchQuery);
      entry.hidden = !matched;
      if (matched) count++;
    });
    series.hidden = hasQuery && count === 0;
    const body = series.querySelector('[data-book-series-body]');
    const toggle = series.querySelector('[data-act="seriestoggle"]');
    const expanded = hasQuery ? count > 0 : series.dataset.expanded === 'true';
    if (body) body.hidden = !expanded;
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.disabled = hasQuery;
      toggle.title = hasQuery ? '검색 중에는 결과를 자동으로 펼칩니다. 검색을 지우면 다시 접을 수 있습니다.' : '';
    }
    const arrow = series.querySelector('[data-book-series-arrow]');
    if (arrow) arrow.textContent = expanded ? '▾' : '▸';
    shown += count;
  });
  document.querySelectorAll('[data-book-vendor]').forEach(vendor => {
    const matches = vendor.querySelectorAll('[data-book-entry]:not([hidden])').length;
    const body = vendor.querySelector('[data-book-vendor-body]');
    const toggle = vendor.querySelector('[data-act="vendortoggle"]');
    const expanded = hasQuery ? matches > 0 : vendor.dataset.closed !== 'true';
    vendor.hidden = hasQuery && matches === 0;
    updateBookBatchOutsideSearch(vendor, hasQuery);
    if (body) body.hidden = !expanded;
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.disabled = hasQuery;
      toggle.title = hasQuery ? '검색 중에는 결과를 자동으로 펼칩니다. 검색을 지우면 다시 접을 수 있습니다.' : '';
    }
    const arrow = vendor.querySelector('[data-book-vendor-arrow]');
    if (arrow) arrow.textContent = expanded ? '▾' : '▸';
  });
  const status = document.querySelector('[data-book-search-status]');
  if (status) status.textContent = hasQuery
    ? shown + '권 검색됨 · 검색 중에는 결과를 자동으로 펼칩니다. 접기는 검색을 지운 뒤 사용할 수 있습니다.'
    : '전체 ' + shown + '권';
  const empty = document.querySelector('[data-book-search-empty]');
  if (empty) empty.hidden = !hasQuery || shown > 0;
}

function vendorTypeBadge(vend) {
  if (!vend) return '';
  if (vend.type === 'other') return '<span class="tag" style="color:var(--navy)">등록 주문처</span>';
  return vend.type === 'online'
    ? '<span class="tag" style="color:var(--navy)">온라인 직접 주문</span>'
    : '<span class="tag" style="color:var(--navy)">전화·문자 주문</span>';
}

function bookPendingOrderCount(b) {
  return new Set(bookPendingOrders(b).map(row => row.taskId)).size;
}
/** 목록 한 행은 주문의 교재 한 종이다. 취소·배부가 끝난 행은 진행 건수에서 제외한다. */
function bookPendingOrders(book) {
  return bookOrderRows.filter(row => !['student_handed', 'cancelled'].includes(row.stage) &&
    (row.bookId ? String(row.bookId) === String(book.id) : row.title === book.title));
}

/** 같은 교재를 아직 배부받지 않은 학생만 중복 주문 안내에 쓴다. */
function activeBookOrderStudentIds(bookId, retryTaskId) {
  const ids = bookPendingOrders({ id: bookId }).filter(row => row.taskId !== retryTaskId)
    .flatMap(row => row.students || []).map(student => String(student.id));
  return new Set(ids);
}

function canCancelOrder(row) {
  return row && row.stage === 'order_waiting' && !row.integrity && row.taskUpdatedAt > 0 &&
    (session.isAdmin || row.owner === session.staffId) &&
    bookOrderRows.every(item => item.taskId !== row.taskId || ['order_waiting', 'cancelled'].includes(item.stage));
}

/** 일괄 주문용 선택 상태 — 책 id 집합. 거래처 섹션마다 그 안의 선택분만 쓴다 */
const batchSelection = new Set();
let batchDraft = null;     // 모달에 띄운 선택 책 목록 [{id,title}]
let batchVendorName = '';
let batchOrderTaskId = ''; // 응답 유실 시 같은 ID로 재시도해 중복 주문을 막는다
let batchOrderDraftMode = '', batchOrderDraftVendorKey = '';

function orderStudentCandidates() {
  if (!rosterDb || !Array.isArray(privateBookOrderStudents)) return [];
  const fullRosterById = new Map((rosterDb.students || []).map(student => [String(student.id), student]));
  return privateBookOrderStudents.map(student => session.isAdmin
    ? (fullRosterById.get(String(student.id)) || student) : student);
}

function bookOrderStudentScopeText() {
  return session.isAdmin ? '재원생 전체' : '내 담당 수업 학생 전체';
}

/** 교재 선택에서는 학교급만 적힌 school과 같은 급의 학년을 한 번만 표시한다. */
function bookOrderStudentSchoolGradeLabel(student) {
  const school = String(student && student.school || '').trim();
  const normalizedSchool = school.normalize('NFKC').replace(/\s+/g, '');
  const genericLevel = ({
    '초': '초', '초등': '초', '초교': '초', '초등학교': '초',
    '중': '중', '중등': '중', '중교': '중', '중학교': '중',
    '고': '고', '고등': '고', '고교': '고', '고등학교': '고'
  })[normalizedSchool] || '';
  const grade = studentDisplayGradeLabel(student);
  const gradeLevel = (grade.match(/^(초|중|고)[1-6]$/) || [])[1] || '';
  return genericLevel && genericLevel === gradeLevel
    ? grade : studentSchoolGradeDetailLabel(student);
}

function orderStudentPicker(row) {
  const students = orderStudentCandidates();
  const selectedIds = new Set((Array.isArray(row.studentIds) ? row.studentIds : []).map(String));
  if (!students.length) return '<div class="hint">주문 학생을 고르려면 최신 재원 명단을 먼저 확인해 주세요.</div>';
  return '<details class="book-order-picker" data-persist-key="external-students"><summary>사용 학생 선택 · ' + esc(bookOrderStudentScopeText()) + ' · 선택 인원이 주문 수량</summary>' +
    '<div class="book-order-picker-list">' + students.map(student =>
      '<label class="book-order-picker-option"><input type="checkbox" data-order-student data-book="' + esc(row.id) + '" value="' + esc(student.id) + '"' +
      (selectedIds.has(String(student.id)) ? ' checked' : '') + '>' +
      '<span>' + esc(student.name || '이름 미입력') + ' <small class="card-sub">' +
      esc(bookOrderStudentSchoolGradeLabel(student) || '학교·학년 미지정') + '</small></span></label>').join('') +
    '</div></details>';
}

function orderPriceInput(row) {
  return '<div class="book-order-price"><label class="fl">교재 금액 (1권 기준)</label>' +
    '<input class="in" type="number" min="1" max="10000000" step="100" inputmode="numeric" autocomplete="off" ' +
      'data-order-unit-price data-book="' + esc(row.id) + '" aria-label="' + esc(row.title) + ' 1권 금액" placeholder="예: 15000" value="' +
      esc(row.unitPrice || '') + '">' +
    '<div class="small muted mt8">선택 학생 수에 따라 전체 주문 금액을 자동 계산합니다.</div></div>';
}

function selectedOrderStudentIds(bookId) {
  return Array.from(document.querySelectorAll('[data-order-student][data-book="' + CSS.escape(String(bookId)) + '"]:checked'))
    .map(input => String(input.value || '')).filter(Boolean);
}

function selectedOrderUnitPrice(bookId) {
  const input = document.querySelector('[data-order-unit-price][data-book="' + CSS.escape(String(bookId)) + '"]');
  const value = Number(input && input.value);
  return Number.isInteger(value) && value >= 1 && value <= 10000000 ? value : null;
}

function singleOrderModal(book, preserveDraft) {
  if (!preserveDraft) {
    batchDraft = [{ id: book.id, title: book.title, studentIds: [], unitPrice: '' }];
    batchVendorName = book.vendor || '';
    batchOrderTaskId = '';
  }
  batchOrderDraftMode = 'single';
  batchOrderDraftVendorKey = String(book.id || '');
  modal('교재 주문 — ' + book.title,
    '<div class="hint mb14">사용할 학생을 선택하면 선택 인원이 주문 수량이 됩니다. 학생 이름이 아닌 stable studentId로 주문에 연결합니다.</div>' +
    orderPriceInput(batchDraft[0]) + orderStudentPicker(batchDraft[0]),
    '<button class="btn btn-primary btn-block mt14" data-act="bkordersubmit">선택 학생 수량으로 주문대기 등록</button>');
}

function batchOrderModal(vendorKey, preserveDraft) {
  if (!bookDb) return;
  const isUnassigned = vendorKey === UNASSIGNED_VENDOR_KEY;
  const vendorLabel = isUnassigned ? '거래처 미등록' : bookVendorDisplayName(vendorKey);
  const books = preserveDraft && Array.isArray(batchDraft) ? batchDraft : (bookDb.books || []).filter(b =>
    batchSelection.has(b.id) && (isUnassigned ? !b.vendor : b.vendor === vendorKey));
  if (books.length < 2) return toast('같은 거래처에서 2권 이상 선택해 주세요');
  const outsideSearch = booksOutsideSearch(books, vendorLabel, bookSearchQuery);
  if (!preserveDraft) {
    batchDraft = books.map(b => ({ id: b.id, title: b.title, studentIds: [], unitPrice: '' }));
    batchVendorName = isUnassigned ? '' : vendorKey;
    batchOrderTaskId = '';
  }
  batchOrderDraftMode = 'batch';
  batchOrderDraftVendorKey = String(vendorKey || '');
  modal(vendorLabel + ' — ' + books.length + '종 한번에 주문',
    '<div class="hint mb14">같은 출판사의 여러 권을 한 주문으로 등록합니다. 저녁 8시에 다른 주문과 함께 문자 한 통으로 발송됩니다.' +
      (outsideSearch ? '<br><b>검색 밖 ' + outsideSearch + '종 포함</b> — 아래 전체 ' + books.length + '종을 확인해 주세요.' : '') + '</div>' +
    batchDraft.map(row => '<div class="field"><label class="fl">' + esc(row.title) + '</label>' + orderPriceInput(row) + orderStudentPicker(row) + '</div>').join(''),
    '<button class="btn btn-primary btn-block mt14" data-act="bkbatchsubmit">선택 학생 수량으로 주문대기 등록</button>');
}

function bookOrderConfirmationStudentRows(studentIds) {
  const candidates = new Map(orderStudentCandidates().map(student => [String(student.id), student]));
  return (Array.isArray(studentIds) ? studentIds : []).map(id => candidates.get(String(id))).filter(Boolean);
}

function bookOrderItemsHaveCurrentStudents(items) {
  const currentIds = new Set(orderStudentCandidates().map(student => String(student.id)));
  return Array.isArray(items) && items.length > 0 && items.every(item =>
    Array.isArray(item.studentIds) && item.studentIds.length > 0 &&
    item.studentIds.every(id => currentIds.has(String(id))));
}

function bookOrderFinalConfirmationHtml(items) {
  const rows = Array.isArray(items) ? items : [];
  let grandTotal = 0, totalQuantity = 0;
  const body = rows.map(item => {
    const students = bookOrderConfirmationStudentRows(item.studentIds);
    const unitPrice = Number(item.unitPrice) || 0;
    const quantity = students.length;
    const subtotal = unitPrice * quantity;
    totalQuantity += quantity;
    grandTotal += subtotal;
    return '<article class="book-order-confirmation-item"><div class="between"><b>' + esc(item.title || '교재명 미입력') +
      '</b><span class="pill">' + quantity + '권</span></div><div class="small muted mt8">권당 ' +
      unitPrice.toLocaleString('ko-KR') + '원 · 소계 ' + subtotal.toLocaleString('ko-KR') + '원</div>' +
      '<div class="book-order-student-list">' + students.map(student => '<span class="book-order-student">' +
        esc(staffStudentCompactLabel(student, '이름 미입력')) + '</span>').join('') + '</div></article>';
  }).join('');
  return '<div data-book-order-confirmation><div class="hint mb14">아래 교재·가격·학생을 확인해 주세요. 확인 후 주문하기를 눌러야 주문이 등록됩니다.</div>' +
    '<div class="book-order-confirmation-list">' + body + '</div><div class="book-order-confirmation-total">총 ' +
    totalQuantity + '권 · 합계 ' +
    grandTotal.toLocaleString('ko-KR') + '원</div></div>';
}

function openBookOrderFinalConfirmation(kind, items) {
  const confirmation = {
    kind: String(kind || ''),
    items: (Array.isArray(items) ? items : []).map(item => ({ ...item, studentIds: (item.studentIds || []).slice() })),
    confirmReadyAt: Date.now() + 400
  };
  pendingBookOrderConfirmation = confirmation;
  bookOrderConfirmationSubmitting = false;
  modal('교재 주문 최종 확인', bookOrderFinalConfirmationHtml(pendingBookOrderConfirmation.items),
    '<div class="bound-book-actions"><button class="btn btn-ghost" data-act="bookorderconfirmcancel">취소</button>' +
    '<button class="btn btn-primary" data-act="bookorderconfirm" data-book-order-confirm-submit disabled>확인 후 주문하기</button></div>');
  setTimeout(() => {
    if (pendingBookOrderConfirmation !== confirmation || bookOrderConfirmationSubmitting) return;
    const button = document.querySelector('[data-book-order-confirm-submit]');
    if (button) button.disabled = false;
  }, 400);
}

function setBookOrderConfirmationSubmittingUi(submitting) {
  const host = document.querySelector('#modalHost');
  if (!host || host.hidden || !host.querySelector('[data-book-order-confirmation]')) return;
  if (submitting) host.setAttribute('aria-busy', 'true');
  else host.removeAttribute('aria-busy');
  host.querySelectorAll('button[data-act="closemodal"], button[data-act="bookorderconfirmcancel"], button[data-act="bookorderconfirm"]').forEach(control => {
    control.disabled = !!submitting;
    if (control.dataset.act === 'bookorderconfirm') {
      control.textContent = submitting ? '주문 처리 중…' : '확인 후 주문하기';
    }
  });
}

function cancelBookOrderFinalConfirmation() {
  if (bookOrderConfirmationSubmitting) {
    toast('주문을 처리 중입니다. 잠시만 기다려 주세요');
    return false;
  }
  const kind = pendingBookOrderConfirmation && pendingBookOrderConfirmation.kind;
  pendingBookOrderConfirmation = null;
  bookOrderConfirmationSubmitting = false;
  closeModal();
  if (kind !== 'standard' || !bookDb || !Array.isArray(batchDraft)) return true;
  if (batchOrderDraftMode === 'single') {
    const book = (bookDb.books || []).find(row => String(row.id) === batchOrderDraftVendorKey);
    if (book) singleOrderModal(book, true);
  } else if (batchOrderDraftMode === 'batch') {
    batchOrderModal(batchOrderDraftVendorKey, true);
  }
  return true;
}

/** 새 주문은 서버가 현재 재원·담당 범위와 학생 정체성을 봉인한 뒤에만 로컬에 반영한다. */
async function submitBookOrder(items, button, confirmed) {
  if (!bookOrderItemsHaveCurrentStudents(items)) {
    return toast('현재 원생 명단에서 주문 학생을 다시 확인해 주세요');
  }
  // 요청이 성공했는지 확인하지 못한 재시도는 같은 ID로 서버에 넘긴다.
  // 동일 주문은 목록에 먼저 나타나도 서버가 중복 생성 없이 처리한다.
  const duplicateStudent = items.some(item => {
    const activeIds = activeBookOrderStudentIds(item.bookId, batchOrderTaskId);
    return (Array.isArray(item.studentIds) ? item.studentIds : []).some(id => activeIds.has(String(id)));
  });
  if (duplicateStudent) return toast('선택한 학생 중 같은 교재 주문이 이미 진행 중인 학생이 있습니다 — 주문 현황을 확인해 주세요');
  if (!batchVendorName) return toast('교재 정보에서 주문처를 먼저 등록해 주세요');
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  if (!batchOrderTaskId) batchOrderTaskId = 'ord_' + uid();
  if (!confirmed) {
    openBookOrderFinalConfirmation('standard', items);
    return false;
  }
  const taskId = batchOrderTaskId;
  const expectedDelivery = batchVendorName === '쿠팡' ? 'manual_online_v1' : 'scheduled_batch_v1';
  if (button) button.disabled = true;
  try {
    const result = await sync.post('/book-order', {
      app: SYNC_APP, auth: auth, action: 'create', taskId: taskId,
      vendorName: batchVendorName,
      items: items.map(item => ({
        bookId: item.bookId, title: item.title, studentIds: item.studentIds, unitPrice: item.unitPrice,
        ...(Object.prototype.hasOwnProperty.call(item, 'publisherName')
          ? { publisherName: String(item.publisherName || '') } : {})
      }))
    });
    if (!result.task || result.task.id !== taskId || result.task.orderDelivery !== expectedDelivery ||
        Number(result.task.orderIdentityVersion) !== 1) {
      throw new Error('서버의 주문 등록 결과를 확인하지 못했습니다');
    }
    items.forEach(item => batchSelection.delete(item.bookId));
    const totalQty = items.reduce((sum, item) => sum + item.studentIds.length, 0);
    batchDraft = null; batchVendorName = ''; batchOrderTaskId = '';
    batchOrderDraftMode = ''; batchOrderDraftVendorKey = '';
    bookIssueLoaded = false;
    closeModal(); render();
    await loadBookIssues(true);
    toast(totalQty + (expectedDelivery === 'manual_online_v1'
      ? '권 저장 · 1단계에서 쿠팡 주문 결과를 처리해 주세요'
      : '권 저장 · 저녁 8시 일괄 발송 대기'));
    return true;
  } catch (error) {
    toast('주문 등록 실패 — ' + String(error && error.message || error));
    if (button && button.isConnected) button.disabled = false;
    return false;
  }
}

async function cancelSealedBookOrder(row, button) {
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  if (button) button.disabled = true;
  try {
    const result = await sync.post('/book-order', {
      app: SYNC_APP, auth: auth, action: 'cancel', taskId: row.taskId,
      expectedUpdatedAt: Number(row.taskUpdatedAt) || 0
    });
    if (!result.task || result.task.id !== row.taskId || !result.task.deleted ||
        Number(result.task.orderIdentityVersion) !== 1 ||
        !Number.isInteger(Number(result.task.orderCancelledAt)) || Number(result.task.orderCancelledAt) <= 0) {
      throw new Error('서버의 주문 취소 결과를 확인하지 못했습니다');
    }
    bookIssueLoaded = false;
    closeModal(); render(); loadBookIssues(true);
    toast('주문을 취소했습니다');
  } catch (error) {
    if (error && error.code === 'ORDER_CANCEL_SEND_ACTIVE') {
      toast('발송 중·접수 완료된 주문은 취소하지 않았습니다 — 주문 현황을 확인해 주세요');
      bookIssueLoaded = false; loadBookIssues(true);
    } else if (error && error.code === 'REVISION_CONFLICT') {
      toast('주문 상태가 다른 기기에서 바뀌었습니다 — 새로고침 후 다시 확인해 주세요');
      await loadBookIssues(true);
    } else {
      toast('주문 취소 실패 — ' + String(error && error.message || error));
    }
    if (button && button.isConnected) button.disabled = false;
  }
}

const pendingBookOrderItemCancellations = new Set();

function bookOrderTaskControls(taskId) {
  return Array.from(document.querySelectorAll('[data-task]'))
    .filter(control => String(control.dataset.task || '') === String(taskId));
}

async function cancelWaitingBookOrderItem(button) {
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  const taskId = String(button.dataset.task || '');
  const itemIndex = Number(button.dataset.item);
  const row = bookOrderRows.find(item => String(item.taskId) === taskId && Number(item.itemIndex) === itemIndex);
  if (!row || row.stage !== 'order_waiting') return toast('1단계 주문대기 교재만 취소할 수 있습니다');
  const key = taskId + '|' + itemIndex;
  if (pendingBookOrderItemCancellations.has(key)) return;
  if (!confirm(row.title + ' · ' + Number(row.quantity || 0) + '권 주문을 취소할까요?\n취소한 교재는 저녁 주문에서 제외됩니다.')) return;

  pendingBookOrderItemCancellations.add(key);
  const controls = bookOrderTaskControls(taskId);
  controls.forEach(control => { control.disabled = true; });
  try {
    const result = await sync.post('/book-order', {
      app: SYNC_APP,
      auth,
      action: 'cancel_item',
      taskId,
      itemIndex,
      expectedUpdatedAt: Number(row.taskUpdatedAt) || 0
    });
    const cancellation = result && result.cancellation;
    if (!cancellation || String(cancellation.taskId || '') !== taskId ||
        Number(cancellation.itemIndex) !== itemIndex || Number(cancellation.cancelledAt) <= 0) {
      throw new Error('서버의 교재 주문 취소 결과를 확인하지 못했습니다');
    }
    await loadBookIssues(true);
    toast('선택한 교재 주문을 취소했습니다');
  } catch (error) {
    if (error && ['ORDER_CANCEL_NOT_WAITING', 'ORDER_CANCEL_SEND_ACTIVE'].includes(error.code)) {
      toast('1단계 주문대기 상태에서만 취소할 수 있습니다 — 주문 현황을 다시 확인해 주세요');
    } else if (error && error.code === 'REVISION_CONFLICT') {
      toast('주문 상태가 다른 기기에서 바뀌었습니다 — 새로고침 후 다시 확인해 주세요');
    } else {
      toast('교재 주문 취소 실패 — ' + String(error && error.message || error));
    }
    await loadBookIssues(true);
  } finally {
    pendingBookOrderItemCancellations.delete(key);
    controls.forEach(control => { if (control.isConnected) control.disabled = false; });
  }
}

const pendingReceivedBookOrderCancellations = new Set();

function openReceivedBookOrderCancellation(button) {
  const taskId = String(button.dataset.task || '');
  const itemIndex = Number(button.dataset.item);
  const row = bookOrderRows.find(item => String(item.taskId) === taskId && Number(item.itemIndex) === itemIndex);
  const ordered = row && row.stage === 'ordered';
  if (!row || (!ordered && (row.stage !== 'teacher_received' ||
      !['bound_print_v1', 'internal_book_v1'].includes(String(row.orderDelivery || ''))))) {
    return toast('2단계 주문 또는 3단계 내부·제본교재만 취소할 수 있습니다');
  }
  const students = Array.isArray(row.students) ? row.students : [];
  if (!students.length) return toast('취소할 학생 연결을 찾을 수 없습니다');
  const unitPrice = Number(row.unitPrice);
  const priceText = Number.isInteger(unitPrice) && unitPrice > 0
    ? unitPrice.toLocaleString('ko-KR') + '원/권' : '금액 미입력';
  modal('주문취소 — ' + row.title,
    '<div class="hint mb14"><b>교재</b> · ' + esc(row.title) + '<br><b>가격</b> · ' + esc(priceText) +
      '<br><b>주문처</b> · ' + esc(bookVendorDisplayName(row.vendorName || '')) +
      '<br>취소할 학생만 선택해 주세요. 선택하지 않은 학생의 주문은 그대로 남습니다.</div>' +
    '<div class="book-order-picker-list">' + students.map(student =>
      '<label class="book-order-picker-option"><input type="checkbox" data-received-order-cancel-student value="' + esc(student.id) + '">' +
      '<span>' + esc(staffStudentCompactLabel(student, '이름 미입력')) + '</span></label>').join('') + '</div>' +
    (ordered ? '<label class="field mt14"><span class="fl">취소 사유 선택</span><select class="in" data-ordered-cancel-kind>' +
      ['해당 총판 미취급','잘못 주문함','중복 주문','기타'].map(label => '<option>' + label + '</option>').join('') + '</select></label>' +
      '<label class="hint"><input type="checkbox" data-ordered-vendor-confirmed> 총판과 취소 확인을 마쳤습니다</label>' : '') +
    (row.academyRegisteredAt ? '<div class="hint bad">아카 등록 취소 필요 — 아카플로우에서 직접 취소 후 확인해야 합니다.</div>' : '') +
    '<label class="field mt14"><span class="fl">취소 사유 ' + (ordered ? '(추가 설명)' : '(필수)') + '</span>' +
      '<textarea class="in" rows="3" maxlength="300" data-received-order-cancel-reason ' +
        'placeholder="예: 교재 종류를 잘못 선택함"></textarea></label>',
    '<button class="btn btn-danger btn-block" data-act="bookorderreceivedcancelsave" data-task="' + esc(taskId) +
      '" data-item="' + itemIndex + '" data-ordered="' + (ordered ? '1' : '0') + '" data-rev="' + Number(row.revision || 0) + '">선택 학생 주문취소 확인</button>');
}

async function saveReceivedBookOrderCancellation(button) {
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  const taskId = String(button.dataset.task || '');
  const itemIndex = Number(button.dataset.item);
  const key = taskId + '|' + itemIndex;
  if (pendingReceivedBookOrderCancellations.has(key)) return;
  const studentIds = Array.from(document.querySelectorAll('[data-received-order-cancel-student]:checked'))
    .map(input => String(input.value || '')).filter(Boolean);
  const reasonInput = document.querySelector('[data-received-order-cancel-reason]');
  const ordered = button.dataset.ordered === '1';
  const kind = document.querySelector('[data-ordered-cancel-kind]');
  const vendorConfirmed = !!(document.querySelector('[data-ordered-vendor-confirmed]') || {}).checked;
  const reason = ((ordered ? String(kind && kind.value || '') + ' ' : '') + String(reasonInput && reasonInput.value || '')).trim();
  if (ordered && !vendorConfirmed) return toast('총판과 취소 확인을 마쳤는지 체크해 주세요');
  if (!studentIds.length) return toast('취소할 학생을 한 명 이상 선택해 주세요');
  if (!reason) return toast('주문취소 사유를 입력해 주세요');

  pendingReceivedBookOrderCancellations.add(key);
  button.disabled = true;
  try {
    await sync.post('/book-issue', {
      app: SYNC_APP, auth, action: ordered ? 'order_cancel_ordered_students' : 'order_cancel_received_students', taskId, itemIndex,
      revision: Number(button.dataset.rev || 0), studentIds, reason, vendorConfirmed
    });
    closeModal();
    await loadBookIssues(true);
    toast('선택한 학생의 교재 주문을 취소했습니다');
  } catch (error) {
    if (error && ['ORDER_CANCEL_NOT_RECEIVED', 'ORDER_ALL_STUDENTS_CANCELLED'].includes(error.code)) {
      toast('이미 배부되었거나 취소된 주문입니다 — 현황을 새로고침해 주세요');
    } else if (error && error.code === 'REVISION_CONFLICT') {
      toast('주문 상태가 먼저 변경되었습니다 — 현황을 새로고침해 주세요');
    } else {
      toast('교재 주문취소 실패 — ' + String(error && error.message || error));
    }
    await loadBookIssues(true);
    if (button.isConnected) button.disabled = false;
  } finally {
    pendingReceivedBookOrderCancellations.delete(key);
  }
}

function cancelOrderModal(bookId) {
  const b = ((bookDb && bookDb.books) || []).find(x => x.id === bookId);
  if (!b) return;
  const orders = Array.from(new Map(bookPendingOrders(b).filter(canCancelOrder).map(row => [row.taskId, row])).values());
  if (!orders.length) return toast('취소할 주문이 없습니다');
  modal('주문 취소 — ' + b.title,
    orders.map(row => {
      return '<div class="task"><div class="task-body">' +
        '<div class="task-t">' + esc(row.teacherName || '담당 미배정') + '</div>' +
        '<div class="small muted">' + esc(bookVendorDisplayName(row.vendorName)) + '</div>' +
      '<div class="small muted">' + esc(bookOrderRows.filter(item => item.taskId === row.taskId && item.stage !== 'cancelled')
        .map(item => item.title + ' · ' + Number(item.quantity || 0) + '권').join(' / ')) + '</div>' +
        '<button class="btn btn-sm btn-danger mt8" data-act="bkcancel" data-id="' + esc(row.taskId) + '">주문 전체 취소</button>' +
      '</div></div>';
    }).join(''), '');
}

function bookCard(b) {
  const f = flatSections(b);
  const studs = bookStudents(b.id);
  const open = bookOpen.has(b.id);
  const openOrders = bookPendingOrderCount(b);
  const checked = batchSelection.has(b.id);

  let h = '<div class="card">' +
    '<div class="between book-card-head">' +
      '<div class="row book-card-main" style="gap:8px">' +
        '<input type="checkbox" data-act="bkselect" data-id="' + esc(b.id) + '" ' + (checked ? 'checked' : '') +
          ' style="margin-top:4px" aria-label="' + esc(b.title) + ' 일괄 주문 선택">' +
        '<div><div class="card-title">' + esc(b.title) +
          (b.verify ? ' <span class="tag edit">검증필요</span>' : '') +
          (b.source === 'added' ? ' <span class="tag" style="color:var(--navy)">신청 등록</span>' : '') +
          (openOrders ? ' <span class="tag high">주문 진행 ' + openOrders + '</span>' : '') + '</div>' +
        '<div class="small muted">' + [b.subject, b.level, f.length ? '소단원 ' + f.length + '개' : '목차 없음']
          .filter(Boolean).map(esc).join(' · ') + '</div></div></div>' +
      '<div class="row book-card-actions" style="gap:8px">' +
        (bookPendingOrders(b).some(canCancelOrder) ? '<button class="btn btn-sm btn-danger" data-act="bkcancelopen" data-id="' + esc(b.id) + '">취소</button>' : '') +
        '<button class="btn btn-sm btn-ghost" data-act="beopen" data-id="' + esc(b.id) + '">수정</button>' +
        '<button class="btn btn-sm btn-ghost" data-act="bkorder" data-id="' + esc(b.id) + '">주문</button>' +
        '<button class="btn btn-sm btn-ghost" data-act="bkopen" data-id="' + esc(b.id) + '" aria-label="' +
          esc(b.title) + ' 목차 ' + (open ? '접기' : '펼치기') + '" aria-expanded="' + String(open) + '">' +
          (open ? '▾' : '▸') + '</button></div></div>';

  studs.forEach(st => {
    const idx = posOf(b, st.at);
    const done = idx >= 0 ? idx : 0;
    const remain = f.length ? f.length - done : 0;
    const weeks = (st.perWeek && remain) ? Math.ceil(remain / st.perWeek) : 0;
    h += '<hr class="sep"><div class="small"><b>' + esc(st.name) + '</b>' +
      (st.teacher ? ' <span class="muted">(' + esc(st.teacher) + ')</span>' : '') +
      (idx >= 0 ? ' — 현재 <b>' + esc(f[idx].sec) + '</b>' : (st.at ? ' — 위치 미확인' : '')) + '</div>' +
      (f.length ? '<progress class="book-progress" aria-label="' + esc(st.name) +
        ' 교재 진도" value="' + done + '" max="' + f.length + '"></progress>' +
        '<div class="small muted">진행 ' + done + '/' + f.length +
        (weeks ? ' · 주 ' + st.perWeek + '회 기준 약 ' + weeks + '주 남음' : '') +
        (st.goal ? ' · 목표: ' + esc(st.goal) : '') + '</div>' : '');
  });

  if (open) {
    let lastUnit = '';
    h += '<hr class="sep">';
    f.forEach((row, i) => {
      if (row.unit !== lastUnit) { h += '<div class="sect" style="margin:10px 0 4px">' + esc(row.unit) + '</div>'; lastUnit = row.unit; }
      const marks = studs.filter(st => posOf(b, st.at) === i).map(st => ' <span class="tag doing">◀ ' + esc(st.name) + '</span>').join('');
      h += '<div class="small" style="padding:3px 0">' + (i + 1) + '. ' + esc(row.sec) + marks + '</div>';
    });
    if (!f.length) h += '<div class="small muted">목차가 아직 없습니다 — ' + esc(b.note || '') + '</div>';
  }
  return h + '</div>';
}

/* ── 새 교재 추가 신청 ──
 * textbooks.json은 정적 파일이라 앱에서 직접 못 고친다. 선생님이 신청하면(request)
 * 원장이 검토(review)해 승인해야 교재 목록에 나타난다. 원장이 직접 신청하면 검토
 * 없이 바로 등록된다. 승인 요청 → 검토 골격은 수업 정보 변경 요청과 같다. */
let ownBookAddQueue = [];
let ownBookAddQueueLoaded = false;
let ownBookAddQueueLoading = false;
let ownBookAddQueueError = '';

const BOOK_ADD_STATUS_LABEL = {
  approval_waiting: ['원장 검토 대기', 'warn'],
  approved: ['등록됨', 'ok'],
  rejected: ['반려', 'bad'],
  cancelled: ['취소', '']
};

async function loadOwnBookAddQueue(force) {
  if (!session.isStaffLink || ownBookAddQueueLoading || (ownBookAddQueueLoaded && !force)) return;
  const auth = sync.auth();
  if (!auth) { ownBookAddQueueError = '로그인이 필요합니다'; ownBookAddQueueLoaded = true; return; }
  ownBookAddQueueLoading = true; ownBookAddQueueError = '';
  renderAfterSync();
  try {
    const result = await sync.post('/book-add-request', { app: SYNC_APP, auth: auth, action: 'list', limit: 100 });
    ownBookAddQueue = result.requests || [];
    ownBookAddQueueLoaded = true;
  } catch (error) {
    ownBookAddQueueError = String(error && error.message || error);
    ownBookAddQueueLoaded = true;
  } finally {
    ownBookAddQueueLoading = false;
    renderAfterSync();
  }
}

function bookAddSummary(item) {
  const parts = [];
  if (item.subject) parts.push('과목: ' + esc(item.subject));
  if (item.level) parts.push('레벨: ' + esc(item.level));
  if (item.vendorName) parts.push('거래처: ' + esc(bookVendorDisplayName(item.vendorName)));
  const sectionCount = (item.units || []).reduce((n, u) => n + ((u.sections || []).length), 0);
  if (sectionCount) parts.push('소단원 ' + sectionCount + '개');
  return parts.join(' · ');
}

function ownBookAddCard(item) {
  const status = BOOK_ADD_STATUS_LABEL[item.status] || [item.status, ''];
  return '<div class="card"><div class="between mb8"><div><div class="card-title">' + esc(item.title) +
      '</div><div class="small muted">' + bookAddSummary(item) + '</div></div>' +
      '<span class="pill ' + status[1] + '">' + esc(status[0]) + '</span></div>' +
    (item.note ? '<div class="small muted mt14">메모 — ' + esc(item.note) + '</div>' : '') +
    (item.reviewNote ? '<div class="hint mt14"><b>원장 반려 사유</b><br>' + esc(item.reviewNote) + '</div>' : '') +
    '</div>';
}

function viewOwnBookAddRequests() {
  if (!ownBookAddQueueLoaded && !ownBookAddQueueLoading) setTimeout(() => loadOwnBookAddQueue(false), 0);
  if (ownBookAddQueueLoading) return '<div class="card"><div class="empty">내 교재 신청을 불러오는 중입니다.</div></div>';
  if (ownBookAddQueueError) return '<div class="card alert"><div class="small">불러오기 실패 — ' + esc(ownBookAddQueueError) + '</div></div>';
  if (!ownBookAddQueue.length) return '';
  let h = '<div class="card"><div class="card-title">내가 신청한 교재</div>' +
    '<div class="card-sub">직접 신청한 새 교재의 승인 상태입니다.</div>' +
    '<button class="btn btn-sm btn-ghost mt14" data-act="baownrefresh">새로고침</button></div>';
  return h + ownBookAddQueue.map(ownBookAddCard).join('');
}

function bookAddModal() {
  const vendors = (bookDb && bookDb.vendors) || [];
  modal('새 교재 추가 신청',
    '<div class="hint mb14">' + (session.isAdmin
      ? '원장님이 신청하면 검토 없이 바로 교재 목록에 등록됩니다.'
      : '신청하면 원장님이 검토·승인한 뒤 교재 목록에 나타납니다. 승인 전까지는 목록에 보이지 않습니다.') + '</div>' +
    '<div class="field"><label class="fl" for="baTitle">교재명 *</label><input class="in" id="baTitle" required placeholder="예: 독해력 마스터 3단계"></div>' +
    '<div class="grid2">' +
      '<div class="field"><label class="fl" for="baSubject">과목</label><input class="in" id="baSubject" placeholder="예: 국어 독해"></div>' +
      '<div class="field"><label class="fl" for="baLevel">학년/레벨</label><input class="in" id="baLevel" placeholder="예: 초4"></div>' +
    '</div>' +
    '<div class="field"><label class="fl" for="baVendor">거래처(주문처)</label><select class="in" id="baVendor">' +
      '<option value="">미정 — 나중에 확인</option>' +
      vendors.map(v => '<option value="' + esc(v.name) + '">' + esc(bookVendorDisplayName(v)) + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label class="fl" for="baSections">목차 (선택)</label><textarea class="in" id="baSections" rows="5" placeholder="대단원 이름은 그대로 한 줄, 소단원은 앞에 &quot;- &quot;를 붙여주세요. 예:\nⅠ. 사실적 독해\n- 중심 문장 찾기\n- 세부 내용 확인"></textarea></div>' +
    '<div class="field"><label class="fl" for="baNote">메모</label><textarea class="in" id="baNote" rows="2" placeholder="예: 새로 들어온 학생용, 재고 확인 필요 등"></textarea></div>',
    '<button class="btn btn-primary btn-block mt14" data-act="basubmit">' + (session.isAdmin ? '교재 등록' : '원장님께 신청 보내기') + '</button>');
}

async function submitBookAdd(button) {
  const title = (($('#baTitle') || {}).value || '').trim();
  if (!title) return toast('교재명을 입력해 주세요');
  const subject = (($('#baSubject') || {}).value || '').trim();
  const level = (($('#baLevel') || {}).value || '').trim();
  const vendorName = (($('#baVendor') || {}).value || '').trim();
  const units = textToUnits(($('#baSections') || {}).value || '');
  const note = (($('#baNote') || {}).value || '').trim();
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  if (button) button.disabled = true;
  try {
    const result = await sync.post('/book-add-request', {
      app: SYNC_APP, auth: auth, action: 'submit', title: title, subject: subject, level: level,
      vendorName: vendorName, units: units, note: note
    });
    ownBookAddQueueLoaded = false;
    const approvedNow = result.request && result.request.status === 'approved';
    if (approvedNow) { approvedBookAdditionsLoaded = false; loadApprovedBookAdditions(true); }
    toast(result.idempotent ? '같은 이름의 신청이 이미 접수돼 있습니다'
      : (approvedNow ? '교재를 등록했습니다' : '원장님께 교재 추가를 신청했습니다'));
    closeModal(); render();
  } catch (error) {
    toast('신청 실패 — ' + (error.message || error));
    if (button) button.disabled = false;
  }
}

/* ── 기존 교재 수정 신청 ── 새 교재 추가 신청과 같은 골격, 대상은 book_id로 지정한다 */
let ownBookEditQueue = [];
let ownBookEditQueueLoaded = false;
let ownBookEditQueueLoading = false;
let ownBookEditQueueError = '';
let beForm = null;   // { bookId }

async function loadOwnBookEditQueue(force) {
  if (!session.isStaffLink || ownBookEditQueueLoading || (ownBookEditQueueLoaded && !force)) return;
  const auth = sync.auth();
  if (!auth) { ownBookEditQueueError = '로그인이 필요합니다'; ownBookEditQueueLoaded = true; return; }
  ownBookEditQueueLoading = true; ownBookEditQueueError = '';
  renderAfterSync();
  try {
    const result = await sync.post('/book-edit-request', { app: SYNC_APP, auth: auth, action: 'list', limit: 100 });
    ownBookEditQueue = result.requests || [];
    ownBookEditQueueLoaded = true;
  } catch (error) {
    ownBookEditQueueError = String(error && error.message || error);
    ownBookEditQueueLoaded = true;
  } finally {
    ownBookEditQueueLoading = false;
    renderAfterSync();
  }
}

function ownBookEditCard(item) {
  const status = BOOK_ADD_STATUS_LABEL[item.status] || [item.status, ''];
  return '<div class="card"><div class="between mb8"><div><div class="card-title">' + esc(item.title) +
      '</div><div class="small muted">' + bookAddSummary(item) + '</div></div>' +
      '<span class="pill ' + status[1] + '">' + esc(status[0]) + '</span></div>' +
    (item.note ? '<div class="small muted mt14">메모 — ' + esc(item.note) + '</div>' : '') +
    (item.reviewNote ? '<div class="hint mt14"><b>원장 반려 사유</b><br>' + esc(item.reviewNote) + '</div>' : '') +
    '</div>';
}

function viewOwnBookEditRequests() {
  if (!ownBookEditQueueLoaded && !ownBookEditQueueLoading) setTimeout(() => loadOwnBookEditQueue(false), 0);
  if (ownBookEditQueueLoading) return '<div class="card"><div class="empty">내 교재 수정 신청을 불러오는 중입니다.</div></div>';
  if (ownBookEditQueueError) return '<div class="card alert"><div class="small">불러오기 실패 — ' + esc(ownBookEditQueueError) + '</div></div>';
  if (!ownBookEditQueue.length) return '';
  let h = '<div class="card"><div class="card-title">내가 신청한 교재 수정</div>' +
    '<div class="card-sub">직접 신청한 교재 정보 수정의 승인 상태입니다.</div>' +
    '<button class="btn btn-sm btn-ghost mt14" data-act="beownrefresh">새로고침</button></div>';
  return h + ownBookEditQueue.map(ownBookEditCard).join('');
}

function editBookModal(bookId) {
  const b = ((bookDb && bookDb.books) || []).find(x => x.id === bookId);
  if (!b) return toast('교재를 찾을 수 없습니다');
  beForm = { bookId: bookId };
  const vendors = (bookDb && bookDb.vendors) || [];
  modal('교재 정보 수정 — ' + b.title,
    '<div class="hint mb14">' + (session.isAdmin
      ? '원장님이 수정하면 검토 없이 바로 반영됩니다.'
      : '수정 신청하면 원장님이 검토·승인한 뒤 반영됩니다. 승인 전까지는 원래 정보가 그대로 보입니다.') + '</div>' +
    '<div class="field"><label class="fl" for="beTitle">교재명 *</label><input class="in" id="beTitle" required value="' + esc(b.title) + '"></div>' +
    '<div class="grid2">' +
      '<div class="field"><label class="fl" for="beSubject">과목</label><input class="in" id="beSubject" value="' + esc(b.subject || '') + '"></div>' +
      '<div class="field"><label class="fl" for="beLevel">학년/레벨</label><input class="in" id="beLevel" value="' + esc(b.level || '') + '"></div>' +
    '</div>' +
    '<div class="field"><label class="fl" for="beVendor">거래처(주문처)</label><select class="in" id="beVendor">' +
      '<option value="">미정 — 나중에 확인</option>' +
      vendors.map(v => '<option value="' + esc(v.name) + '"' + (b.vendor === v.name ? ' selected' : '') + '>' + esc(bookVendorDisplayName(v)) + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label class="fl" for="beSections">목차</label><textarea class="in" id="beSections" rows="6">' + esc(unitsToText(b.units)) + '</textarea>' +
      '<div class="hint">대단원 이름은 그대로 한 줄, 소단원은 앞에 "- "를 붙여주세요.</div></div>' +
    '<div class="field"><label class="fl" for="beNote">메모</label><textarea class="in" id="beNote" rows="2">' + esc(b.note || '') + '</textarea></div>',
    '<button class="btn btn-primary btn-block mt14" data-act="besubmit">' + (session.isAdmin ? '수정 반영' : '원장님께 수정 신청 보내기') + '</button>');
}

async function submitBookEdit(button) {
  if (!beForm) return;
  const title = (($('#beTitle') || {}).value || '').trim();
  if (!title) return toast('교재명을 입력해 주세요');
  const subject = (($('#beSubject') || {}).value || '').trim();
  const level = (($('#beLevel') || {}).value || '').trim();
  const vendorName = (($('#beVendor') || {}).value || '').trim();
  const units = textToUnits(($('#beSections') || {}).value || '');
  const note = (($('#beNote') || {}).value || '').trim();
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  if (button) button.disabled = true;
  try {
    const result = await sync.post('/book-edit-request', {
      app: SYNC_APP, auth: auth, action: 'submit', bookId: beForm.bookId, title: title, subject: subject,
      level: level, vendorName: vendorName, units: units, note: note
    });
    ownBookEditQueueLoaded = false;
    const approvedNow = result.request && result.request.status === 'approved';
    if (approvedNow) { approvedBookEditsLoaded = false; loadApprovedBookEdits(true); }
    toast(result.idempotent ? '같은 내용이 이미 접수돼 있습니다'
      : (approvedNow ? '수정을 반영했습니다' : '원장님께 수정을 신청했습니다'));
    beForm = null;
    closeModal(); render();
  } catch (error) {
    toast('신청 실패 — ' + (error.message || error));
    if (button) button.disabled = false;
  }
}

/* ── 학생별 교재 출고·인계 ──
 * privateBookStudents의 stable assignment id가 정본이다. 개인 링크는 /roster와
 * /book-issue 양쪽에서 서버가 본인 학생만 내려주며, UI도 현재 assignment id
 * 목록과 교차해 다른 학생의 응답을 그리지 않는다. 연락처·주소는 다루지 않는다. */
const BOOK_ISSUE_STATUS = {
  unissued: ['미출고', 'warn'], pending: ['미출고', 'warn'], prepared: ['배부 준비', ''],
  issued: ['보관함 출고', 'bad'], handed: ['학생 인계 완료', 'ok'], cancelled: ['출고 취소', 'warn']
};
const BOOK_ISSUE_FILTERS = [
  ['all', '전체'], ['unissued', '미출고'], ['risk', '1일+ 미수령'], ['active', '인계 중'], ['handed', '완료']
];

function normalizeBookIssueStatus(value) {
  const status = String(value || '').toLowerCase();
  return BOOK_ISSUE_STATUS[status] ? status : 'unissued';
}

function bookIssueTime(row, key) {
  const value = row && (row[key] ?? row[key.replace(/[A-Z]/g, c => '_' + c.toLowerCase())]);
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function bookIssueViewRows() {
  const issueByAssignment = new Map((bookIssueRows || []).map(row => [String(row.assignmentId || row.assignment_id || ''), row]));
  const bookById = new Map((((bookDb && bookDb.books) || [])).map(book => [String(book.id), book]));
  const currentIds = new Set();
  const rows = (privateBookStudents || []).map(assignment => {
    const assignmentId = String(assignment.id || assignment.assignmentId || '');
    if (!assignmentId) return null;
    currentIds.add(assignmentId);
    const stored = issueByAssignment.get(assignmentId) || {};
    const book = bookById.get(String(assignment.bookId || '')) || {};
    const status = normalizeBookIssueStatus(stored.status);
    const issuedAt = bookIssueTime(stored, 'issuedAt');
    const handedAt = bookIssueTime(stored, 'handedAt');
    const storedStudentId = String(stored.studentId || stored.student_id || '');
    const storedBookId = String(stored.bookId || stored.book_id || '');
    const identityMismatch = String(stored.integrity || '') === 'mismatch' ||
      !!(storedStudentId && storedStudentId !== String(assignment.studentId || '')) ||
      !!(storedBookId && storedBookId !== String(assignment.bookId || ''));
    const risk = status === 'issued' && !!issuedAt && Date.now() - issuedAt >= 86400000;
    return {
      assignmentId: assignmentId, studentId: String(assignment.studentId || ''), bookId: String(assignment.bookId || ''),
      studentName: String(identityMismatch ? (stored.studentName || stored.student_name || '학생 연결 확인 필요') : (assignment.name || stored.studentName || stored.student_name || '학생 미입력')),
      teacher: String(identityMismatch ? (stored.teacher || '담당 연결 확인 필요') : (assignment.teacher || stored.teacher || '담당 미지정')),
      title: String(identityMismatch ? (stored.bookTitle || stored.book_title || storedBookId || '교재 연결 확인 필요') : (book.title || stored.bookTitle || stored.book_title || assignment.bookId || '교재 미입력')),
      status: status, revision: Number(stored.revision) || 0, issuedAt: issuedAt, handedAt: handedAt,
      updatedAt: bookIssueTime(stored, 'updatedAt'), risk: risk, integrity: identityMismatch ? 'mismatch' : ''
    };
  }).filter(Boolean);
  if (session.isAdmin) {
    (bookIssueRows || []).forEach(stored => {
      const assignmentId = String(stored.assignmentId || stored.assignment_id || '');
      if (!assignmentId || currentIds.has(assignmentId)) return;
      const status = normalizeBookIssueStatus(stored.status);
      const issuedAt = bookIssueTime(stored, 'issuedAt');
      rows.push({
        assignmentId: assignmentId, studentId: String(stored.studentId || stored.student_id || ''), bookId: String(stored.bookId || stored.book_id || ''),
        studentName: String(stored.studentName || stored.student_name || '학생 연결 확인 필요'), teacher: String(stored.teacher || '담당 연결 확인 필요'),
        title: String(stored.bookTitle || stored.book_title || stored.bookId || stored.book_id || '교재 연결 확인 필요'),
        status: status, revision: Number(stored.revision) || 0, issuedAt: issuedAt, handedAt: bookIssueTime(stored, 'handedAt'),
        updatedAt: bookIssueTime(stored, 'updatedAt'), risk: status === 'issued' && !!issuedAt && Date.now() - issuedAt >= 86400000,
        integrity: 'orphan'
      });
    });
  }
  return rows.sort((a, b) => Number(!!b.integrity) - Number(!!a.integrity) || Number(b.risk) - Number(a.risk) ||
    a.studentName.localeCompare(b.studentName, 'ko') || a.title.localeCompare(b.title, 'ko'));
}

function bookIssueUnassignedStudents() {
  if (!session.isAdmin) return [];
  if (rosterLoading || rosterErr || !rosterDb || !Array.isArray(rosterDb.students) || !Array.isArray(privateBookStudents)) return null;
  const currentMonth = today().slice(0, 7);
  const assignedStudentIds = new Set(privateBookStudents.map(row => String(row && row.studentId || '')).filter(Boolean));
  return rosterDb.students.filter(student => student && student.id && student.start <= currentMonth &&
    (!student.end || student.end > currentMonth) && !assignedStudentIds.has(String(student.id)))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ko'));
}

function bookIssueUnassignedHtml(students) {
  if (!session.isAdmin) return '';
  if (students === null) return '<section class="card alert book-issue-unassigned"><div class="card-title">교재 미배정 현황 확인 대기</div>' +
    '<div class="card-sub">최신 원생 명단을 확인하지 못해 이전 명단의 숫자를 표시하지 않습니다.</div>' +
    '<button class="btn btn-sm btn-ghost mt14" data-act="bookissuerefresh">원생 명단 다시 불러오기</button></section>';
  if (!students.length) return '';
  return '<details class="card book-issue-unassigned"><summary class="between"><span><b>교재 미배정 · 확인 필요 ' +
    students.length + '명</b><span class="card-sub">현재 재원 명단에 있지만 학생별 교재 배정이 없습니다.</span></span><span class="pill bad">확인 필요</span></summary>' +
    '<div class="hint mt8">명단 누락을 숨기지 않기 위한 확인 목록입니다. 교재는 자동 배정하지 않습니다.</div>' +
    students.map(student => '<div class="between mt8"><div><b>' + esc(staffStudentCompactLabel(student, '이름 미입력')) + '</b></div><span class="pill warn">미배정</span></div>').join('') + '</details>';
}

let bookIssueLoadPromise = null;
let bookIssueQueuedRefresh = null;
function loadBookIssues(force) {
  if (bookIssueLoadPromise) {
    if (!force) return bookIssueLoadPromise;
    // 변경 응답보다 먼저 시작한 조회는 최신 상태를 보장하지 않는다.
    if (!bookIssueQueuedRefresh) bookIssueQueuedRefresh = bookIssueLoadPromise.then(() => {
      bookIssueQueuedRefresh = null;
      return loadBookIssues(true);
    });
    return bookIssueQueuedRefresh;
  }
  if (bookIssueLoaded && !force) return;
  const auth = sync.auth();
  if (!auth) return;
  bookIssueLoading = true;
  bookIssueError = '';
  bookIssueLoadPromise = sync.post('/book-issue', { app: SYNC_APP, auth, action: 'list' })
    .then(result => {
      if (!Array.isArray(result.issues) || !Array.isArray(result.orders)) throw new Error('교재 목록 응답을 확인해 주세요');
      bookIssueRows = result.issues;
      bookOrderRows = result.orders;
    })
    .catch(error => {
      bookIssueRows = [];
      bookOrderRows = [];
      bookIssueError = String(error.message || error);
    })
    .finally(() => {
      bookIssueLoading = false;
      bookIssueLoaded = true;
      bookIssueLoadPromise = null;
      renderAfterSync();
    });
  renderAfterSync();
  return bookIssueLoadPromise;
}

function bookIssueMatches(row) {
  if (bookIssueFilter === 'unissued' && !['unissued', 'pending'].includes(row.status)) return false;
  if (bookIssueFilter === 'risk' && !row.risk) return false;
  if (bookIssueFilter === 'active' && !['prepared', 'issued'].includes(row.status)) return false;
  if (bookIssueFilter === 'handed' && row.status !== 'handed') return false;
  return true;
}

function applyBookIssueSearch(value) {
  bookIssueSearchQuery = String(value || '');
  const terms = bookIssueSearchQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const cards = Array.from(document.querySelectorAll('[data-book-issue-card]'));
  let shown = 0;
  cards.forEach(card => {
    const match = terms.every(term => String(card.dataset.search || '').includes(term));
    card.hidden = !match;
    if (match) shown++;
  });
  const status = document.querySelector('[data-book-issue-search-status]');
  if (status) status.textContent = terms.length ? shown + '건 검색됨' : cards.length + '건 표시 중';
  const empty = document.querySelector('[data-book-issue-search-empty]');
  if (empty) empty.hidden = !terms.length || shown > 0;
}

function restoreBookIssueFocus() {
  const key = bookIssueRestoreFocus;
  if (!key) return false;
  bookIssueRestoreFocus = null;
  const button = document.querySelector('[data-book-issue-focus="' + CSS.escape(key) + '"]');
  if (!button) return false;
  button.focus({ preventScroll: true });
  return true;
}

function bookIssueActionButtons(row) {
  if (row.integrity) return '<button class="btn btn-sm btn-ghost" disabled aria-disabled="true">연결 확인 후 처리</button>';
  const base = ' data-id="' + esc(row.assignmentId) + '" data-rev="' + row.revision + '"';
  if (['unissued', 'pending'].includes(row.status)) {
    return '<button class="btn btn-sm btn-primary" data-act="bookissuetransition" data-next="prepared"' + base + ' data-book-issue-focus="' + esc(row.assignmentId) + '">배부 준비</button>';
  }
  if (row.status === 'cancelled') return '<button class="btn btn-sm btn-primary" data-act="bookissuetransition" data-next="reissue" data-reason-required="true"' + base +
    ' data-book-issue-focus="' + esc(row.assignmentId) + '">사유 입력·재출고</button>';
  if (row.status === 'prepared') return '<button class="btn btn-sm btn-primary" data-act="bookissuetransition" data-next="issued"' + base + ' data-book-issue-focus="' + esc(row.assignmentId) + '">보관함 출고</button>' +
    '<button class="btn btn-sm btn-ghost" data-act="bookissuetransition" data-next="cancelled" data-reason-required="true"' + base + '>출고 취소</button>';
  if (row.status === 'issued') return '<button class="btn btn-sm btn-primary" data-act="bookissuetransition" data-next="handed"' + base + ' data-book-issue-focus="' + esc(row.assignmentId) + '">학생 인계 완료</button>' +
    '<button class="btn btn-sm btn-ghost" data-act="bookissuetransition" data-next="cancelled" data-reason-required="true"' + base + '>출고 취소</button>';
  return '<button class="btn btn-sm btn-ghost" data-act="bookissuetransition" data-next="reissue" data-reason-required="true"' + base + ' data-book-issue-focus="' + esc(row.assignmentId) + '">인계 취소·재출고</button>';
}

function bookIssueCard(row) {
  const labelRow = BOOK_ISSUE_STATUS[row.status] || BOOK_ISSUE_STATUS.unissued;
  const timeText = row.status === 'handed' && row.handedAt ? '인계 ' + new Date(row.handedAt).toLocaleString('ko-KR')
    : row.issuedAt ? '출고 ' + new Date(row.issuedAt).toLocaleString('ko-KR') : '아직 보관함에서 출고되지 않음';
  return '<article class="card book-issue-card' + (row.risk ? ' is-risk' : '') + '" data-book-issue-card data-search="' +
    esc([row.studentName, row.teacher, row.title, labelRow[0]].join(' ').toLocaleLowerCase()) + '">' +
    '<div class="between"><div><div class="card-title">' + esc(row.studentName) + ' · ' + esc(row.title) + '</div>' +
      '<div class="card-sub">담당 ' + esc(row.teacher) + ' · ' + esc(timeText) + '</div></div>' +
      '<span class="pill ' + labelRow[1] + '">' + esc(labelRow[0]) + '</span></div>' +
    (row.integrity ? '<div class="hint mt8"><b>연결 끊김·확인 필요</b> — ' +
      (row.integrity === 'mismatch' ? '같은 배정 ID의 학생 또는 교재 정보가 달라 자동 연결하지 않았습니다.' : '현재 교재 배정에서 사라진 과거 출고 기록입니다. 미인계 여부를 확인하세요.') + '</div>' : '') +
    (row.risk ? '<div class="hint mt8"><b>누락 위험</b> — 보관함 출고 후 실제 24시간 이상 학생 인계가 확인되지 않았습니다.</div>' : '') +
    '<div class="ops-actions">' + bookIssueActionButtons(row) + '</div></article>';
}

function viewLegacyBookIssues() {
  if (!bookIssueLoaded && !bookIssueLoading) setTimeout(() => loadBookIssues(false), 0);
  const unassigned = bookIssueUnassignedStudents();
  const unassignedHtml = bookIssueUnassignedHtml(unassigned);
  if (rosterErr) return '<section class="card alert"><h2 class="card-title">원생별 교재 정보를 불러오지 못했습니다</h2>' +
    '<p class="card-sub">' + esc(rosterErr) + '</p><button class="btn btn-sm btn-ghost mt8" data-act="bookissuerefresh">다시 시도</button></section>';
  if (!bookIssueLoaded || !rosterDb) return '<section class="card book-issue-board"><div class="empty" role="status">학생별 출고 현황을 불러오는 중…</div></section>';
  if (bookIssueError) return '<section class="card alert book-issue-board"><div class="card-title">학생별 출고 현황을 불러오지 못했습니다</div>' +
    '<div class="card-sub">' + esc(bookIssueError) + '</div><button class="btn btn-sm btn-ghost mt14" data-act="bookissuerefresh">다시 시도</button></section>' + unassignedHtml;
  const all = bookIssueViewRows();
  const visible = all.filter(bookIssueMatches);
  const unissued = all.filter(row => ['unissued', 'pending'].includes(row.status)).length;
  const risk = all.filter(row => row.risk).length;
  const issuedToday = all.filter(row => row.issuedAt && ymd(new Date(row.issuedAt)) === today()).length;
  const handed = all.filter(row => row.status === 'handed').length;
  let h = '<section class="card book-issue-board"><div class="between"><div><div class="card-title">기존 교재 출고 이력</div>' +
    '<div class="card-sub">보관함에서 꺼낸 시점과 학생에게 직접 전달한 시점을 나눠 누락을 찾습니다.</div></div>' +
    '<button class="btn btn-sm btn-ghost" data-act="bookissuerefresh" aria-label="학생별 출고 현황 새로고침">새로고침</button></div>' +
    '<div class="ops-kpis book-issue-kpis" aria-label="교재 출고 요약"><div class="ops-kpi"><b>' + unissued + '</b><span>미출고</span></div>' +
      '<div class="ops-kpi' + (risk ? ' is-alert' : '') + '"><b>' + risk + '</b><span>출고 후 1일+ 미수령</span></div>' +
      '<div class="ops-kpi"><b>' + issuedToday + '</b><span>오늘 출고</span></div><div class="ops-kpi"><b>' + handed + '</b><span>인계 완료</span></div>' +
      (session.isAdmin ? (unassigned === null
        ? '<div class="ops-kpi is-alert"><b>—</b><span>미배정 확인 불가</span></div>'
        : '<div class="ops-kpi' + (unassigned.length ? ' is-alert' : '') + '"><b>' + unassigned.length + '</b><span>교재 미배정 · 확인 필요</span></div>') : '') + '</div>' +
    '<div class="ops-toolbar"><div class="chips" aria-label="교재 출고 상태 필터">' + BOOK_ISSUE_FILTERS.map(filter =>
      '<button class="chip ' + (bookIssueFilter === filter[0] ? 'on' : '') + '" data-act="bookissuefilter" data-status="' + filter[0] + '" aria-pressed="' + (bookIssueFilter === filter[0]) + '">' + filter[1] + '</button>').join('') + '</div>' +
      '<input class="in ops-search" type="search" data-book-issue-search aria-label="학생별 출고 검색" placeholder="학생·선생님·교재·상태 검색" value="' + esc(bookIssueSearchQuery) + '">' +
      '<span class="small muted" data-book-issue-search-status role="status" aria-live="polite"></span></div></section>';
  h += unassignedHtml;
  h += '<div class="book-issue-grid">' + visible.map(bookIssueCard).join('') + '</div>' +
    '<div class="onboarding-empty-search" data-book-issue-search-empty hidden>검색 결과가 없습니다.</div>';
  if (!visible.length) h += '<div class="card"><div class="empty">' + (all.length ? '이 상태에 해당하는 교재가 없습니다.' : '학생에게 배정된 교재가 없습니다.') + '</div></div>';
  return h;
}

function bookOrderStageRows(stage) {
  if (stage === 'order_result') return bookOrderRows.filter(row => ['ordered', 'order_failed', 'order_check'].includes(row.stage));
  return bookOrderRows.filter(row => row.stage === stage && !(row.studentHandedAt && row.academyRegisteredAt && !row.academyCorrectionNeeded));
}

function bookOrderMessageStatusLabel(row) {
  if (row.messageDeliveryState === 'phone_ordered') return ['전화 주문 완료', 'ok'];
  if (row.messageDeliveryState === 'provider_queued') return ['문자 접수 · 발송 대기', 'warn'];
  if (row.messageDeliveryState === 'carrier_processing') return ['통신사 전달 중', 'warn'];
  if (row.messageDeliveryState === 'delivered') return ['문자 수신 완료', 'ok'];
  if (row.messageDeliveryState === 'failed') return ['문자 발송 실패', 'bad'];
  if (row.messageDeliveryState === 'unknown') return ['발송 결과 확인 필요', 'warn'];
  return null;
}

function bookOrderStatusLabel(row) {
  if (row.stage === 'cancelled') return ['주문취소', 'bad'];
  if (row.needsStudentLink) return ['학생 연결 필요', 'warn'];
  if (row.integrity) return ['연결 확인 필요', 'bad'];
  if (row.stage === 'order_waiting') return ['주문대기', 'warn'];
  if (row.stage === 'order_failed') return ['주문실패', 'bad'];
  if (row.stage === 'order_check') return ['주문 결과 확인 중', 'warn'];
  if (row.stage === 'ordered') return ['주문완료', 'ok'];
  if (row.stage === 'teacher_received') return ['선생님 수령', 'ok'];
  return row.academyRegisteredAt ? ['아카등록 완료', 'ok'] : ['학생배부 완료', 'ok'];
}

function bookOrderSecondaryMessageStatusHtml(row) {
  const label = bookOrderMessageStatusLabel(row);
  return label ? '<div class="small muted mt8">문자 상태 · ' + esc(label[0]) + '</div>' : '';
}

function bookOrderActionButtons(row) {
  const canViewMessage = !row.integrity && ['scheduled_batch_v1', 'manual_online_v1'].includes(row.orderDelivery) &&
    (session.isAdmin || row.owner === session.staffId);
  return bookOrderDeliveryButtons(row) + bookOrderAcademyButtons(row) +
    (canViewMessage ? '<button class="btn btn-sm btn-ghost" data-act="ordermsg" data-id="' + esc(row.taskId) +
      '">' + (row.orderDelivery === 'manual_online_v1' ? '온라인 주문 내역' : '발주 문구 보기') + '</button>' : '');
}

function openBookOrderMessage(taskId) {
  const items = bookOrderRows.filter(row => row.taskId === taskId && row.stage !== 'cancelled' && !row.integrity);
  if (!items.length) return toast('확인할 주문 내역이 없습니다');
  const first = items[0];
  const online = first.orderDelivery === 'manual_online_v1';
  const message = '안녕하세요, WB 웩슬러브레인센터(독해력학원)입니다.\n교재 주문 부탁드립니다.\n\n' +
    items.map(item => '· ' + item.title + ': ' + (Number(item.quantity) || 0) + '권').join('\n') +
    '\n\n입고 예정일 회신 부탁드립니다. 감사합니다.';
  modal(online ? '온라인 직접 주문' : '발주 문자',
    '<div class="card-sub mb8">주문처 · ' + esc(bookVendorDisplayName(first.vendorName)) + '</div>' +
    '<label class="field"><span class="fl">주문 목록</span><textarea class="in" rows="7" id="order-message"' +
    (online ? ' readonly' : '') + '>' + esc(message) + '</textarea></label>' +
    (online ? '' : '<p class="hint mb8">매일 저녁 8시에 같은 주문처의 주문과 합쳐 문자 한 통으로 자동 발송됩니다.</p>'),
    (online ? '<a class="btn btn-primary" href="https://www.coupang.com" target="_blank" rel="noopener noreferrer">쿠팡 열기</a> ' : '') +
    '<button class="btn btn-ghost" data-act="copyordermsg">주문 목록 복사</button>');
}

function bookOrderAcademyButtons(row) {
  if (!session.isAdmin || row.integrity) return '';
  const correction = !!row.academyCorrectionNeeded;
  if (!correction && (row.academyRegisteredAt || row.needsStudentLink ||
      !['ordered', 'teacher_received', 'student_handed'].includes(row.stage))) return '';
  if (!correction && !(Number(row.unitPrice) > 0)) return '<span class="hint">교재 금액 입력 후 아카등록할 수 있습니다.</span>';
  return '<button class="btn btn-sm btn-primary" data-act="bookordertransition" data-next="' +
    (correction ? 'academy_correct' : 'academy_register') + '" data-task="' + esc(row.taskId) +
    '" data-item="' + Number(row.itemIndex) + '" data-rev="' + Number(row.revision || 0) +
    '" data-academy-rev="' + Number(row.academyRevision || 0) + '">' +
    (correction ? '아카수정완료' : '아카등록완료') + '</button>';
}

function bookOrderDeliveryButtons(row) {
  const canTeacherAct = session.isAdmin || (session.isStaffLink && String(row.owner || '') === session.staffId);
  const base = ' data-task="' + esc(row.taskId) + '" data-item="' + Number(row.itemIndex) + '" data-rev="' + Number(row.revision || 0) +
    '" data-task-updated="' + Number(row.taskUpdatedAt || 0) + '"';
  if (row.canLinkStudents && canTeacherAct) {
    return '<button class="btn btn-sm btn-primary" data-act="bookorderlinkopen"' + base + '>학생 연결</button>';
  }
  if (row.integrity || row.needsStudentLink) return '<button class="btn btn-sm btn-ghost" disabled>학생·교재 연결 확인 필요</button>';
  const cancelButton = row.stage === 'order_waiting' && canTeacherAct
    ? '<button class="btn btn-sm btn-danger" data-act="bookordercancel"' + base + '>주문취소</button>' : '';
  if (row.orderDelivery === 'manual_online_v1' && row.stage === 'order_waiting' && canTeacherAct) {
    return '<button class="btn btn-sm btn-primary" data-act="bookordermanualresult" data-result="completed"' + base + '>쿠팡 주문완료</button>' +
      '<button class="btn btn-sm btn-danger" data-act="bookordermanualresult" data-result="failed"' + base + '>쿠팡 주문실패</button>' +
      cancelButton;
  }
  if (cancelButton) return cancelButton;
  if (row.stage === 'ordered' && canTeacherAct) return '<button class="btn btn-sm btn-primary" data-act="bookordertransition" data-next="receive"' + base + '>수령완료</button>' +
    '<button class="btn btn-sm btn-danger" data-act="bookorderreceivedcancelopen"' + base + '>주문취소</button>';
  if (row.stage === 'teacher_received' && canTeacherAct) return '<button class="btn btn-sm btn-primary" data-act="bookordertransition" data-next="hand"' + base + '>배부완료</button>' +
    (['bound_print_v1', 'internal_book_v1'].includes(String(row.orderDelivery || ''))
      ? '<button class="btn btn-sm btn-danger" data-act="bookorderreceivedcancelopen"' + base + '>주문취소</button>' : '');
  return '';
}

function bookOrderDateText(value) {
  const at = Number(value);
  if (!Number.isFinite(at) || at <= 0) return '미완료';
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '미완료' : date.toLocaleString('ko-KR', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  });
}

function bookOrderMoneyHtml(row) {
  const unitPrice = Number(row.unitPrice);
  if (!Number.isInteger(unitPrice) || unitPrice < 1) return '<div class="book-order-money">교재 금액 · 미입력</div>';
  const quantity = Math.max(0, Number(row.quantity || 0));
  return '<div class="book-order-money">교재 금액 · 권당 ' + unitPrice.toLocaleString('ko-KR') +
    '원 · 합계 ' + (unitPrice * quantity).toLocaleString('ko-KR') + '원</div>';
}

function bookOrderPriceEntryHtml(row) {
  if (!row.canSetUnitPrice) return '';
  return '<div class="book-order-price-entry"><label><span>1회성 교재 금액 (1권 기준)</span>' +
    '<input class="in" type="number" inputmode="numeric" min="1" max="10000000" step="1" ' +
      'data-book-order-price-input aria-label="' + esc(row.title) + ' 권당 교재 금액" placeholder="예: 15000"></label>' +
    '<button class="btn btn-sm btn-primary" data-act="bookorderpricesave" data-task="' + esc(row.taskId) +
      '" data-item="' + Number(row.itemIndex) + '">금액 저장</button>' +
    '<div class="book-order-price-note">한 번 저장하면 변경할 수 없습니다.</div></div>';
}

function bookOrderDatesHtml(row) {
  return '<div class="book-order-dates" aria-label="교재 주문 단계별 날짜">' + [
    ['주문요청', row.orderRequestedAt],
    ['주문완료', row.orderCompletedAt],
    ['수령완료', row.teacherReceivedAt],
    ['배부완료', row.studentHandedAt],
    ['아카등록', row.academyRegisteredAt]
  ].map(item => '<div class="book-order-date"><b>' + item[0] + '</b><span>' + bookOrderDateText(item[1]) + '</span></div>').join('') + '</div>';
}

function bookOrderRowHtml(row) {
  const label = bookOrderStatusLabel(row);
  const students = Array.isArray(row.students) ? row.students : [];
  return '<article class="book-order-row"><div class="between"><div><div class="card-title">' + esc(row.title) + ' · ' + Number(row.quantity || 0) + '권</div>' +
    '<div class="card-sub">주문 ' + esc(row.teacherName || '담당 미지정') + ' · 주문처 ' + esc(bookVendorDisplayName(row.vendorName || '미등록')) + '</div></div><span class="pill ' + label[1] + '">' + label[0] + '</span></div>' +
    bookOrderSecondaryMessageStatusHtml(row) + bookOrderMoneyHtml(row) + bookOrderPriceEntryHtml(row) + bookOrderDatesHtml(row) +
    (row.academyCorrectionNeeded ? '<div class="hint mt8" style="color:var(--coral)"><b>아카 수정 필요</b> · 등록 후 취소·학생·교재·금액 정보가 달라졌습니다. 아카플로우에서 직접 수정한 뒤 확인해 주세요.</div>' :
      row.academyRegisteredAt ? '<div class="hint mt8">아카등록 완료 · 수령·배부는 별도로 처리해 주세요.</div>' : '') +
    (students.length ? '<div class="book-order-student-list">' + students.map(student => '<span class="book-order-student">' +
      esc(staffStudentCompactLabel(student, '이름 미입력')) + '</span>').join('') + '</div>' :
      '<div class="small muted mt8">' + (row.integrity || row.needsStudentLink ? '현재 원생 명단과 주문의 stable studentId 연결을 확인해 주세요.' : '기존 수량 주문 · 학생 연결 없음') + '</div>') +
    (row.stage === 'student_handed' && !row.academyRegisteredAt && session.isAdmin ? '<div class="hint mt8"><b>해야 할 업무 · 아카등록</b></div>' : '') +
    '<div class="ops-actions">' + bookOrderActionButtons(row) + '</div></article>';
}

function bookOrderStageHtml(stage, title, description) {
  const rows = bookOrderStageRows(stage);
  const quantity = rows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
  return '<details class="book-order-stage" data-persist-key="stage-' + stage + '"><summary><b>' + esc(title) + '</b><span class="pill">' + quantity + '권</span></summary>' +
    '<div class="book-order-stage-list">' + (rows.length ? rows.map(bookOrderRowHtml).join('') :
      '<div class="empty">' + esc(description) + '</div>') + '</div></details>';
}

function bookOrderCancellationHistoryHtml() {
  const cancellationTime = row => Math.max(Number(row.orderCancelledAt) || 0,
    ...(row.cancelledStudents || []).map(item => Number(item.cancelledAt) || 0));
  const rows = bookOrderRows.filter(row => row.stage === 'cancelled' || row.cancelledStudents?.length)
    .sort((a, b) => cancellationTime(b) - cancellationTime(a));
  if (!rows.length) return '';
  const quantity = rows.reduce((sum, row) => sum + (row.cancelledStudents?.length || Number(row.quantity) || 0), 0);
  return '<details class="book-order-stage" data-persist-key="cancellations"><summary><b>취소 기록</b><span class="pill">' + quantity + '권</span></summary>' +
    '<div class="book-order-stage-list">' + rows.map(row => '<article class="book-order-row">' +
      '<div class="between"><div><div class="card-title">' + esc(row.title) + '</div>' +
      '<div class="card-sub">주문 ' + esc(row.teacherName || '담당 미지정') + '</div></div><span class="pill bad">취소됨</span></div>' +
      (row.cancelledStudents || []).map(student => '<div class="hint mt8"><b>' + esc(staffStudentCompactLabel(student, '삭제된 원생')) + '</b>' +
        '<br>취소일 · ' + esc(bookOrderDateText(student.cancelledAt)) + '<br>처리자 · ' + esc(student.cancelledByName || '관리자') + '<br>사유 · ' + esc(student.reason || '사유 미입력') + '</div>').join('') +
      (row.academyCorrectionNeeded ? '<div class="hint bad">아카 등록 취소·수정 필요 (외부 아카플로우에서 직접 처리)</div>' + bookOrderAcademyButtons(row) : '') +
      (!row.cancelledStudents?.length ? '<div class="hint mt8">취소일 · ' + bookOrderDateText(row.orderCancelledAt) + '</div>' : '') +
      (row.cancelledStudents?.length && ['scheduled_batch_v1', 'manual_online_v1'].includes(row.orderDelivery) && (session.isAdmin || row.owner === session.staffId)
        ? '<button class="btn btn-ghost mt8" data-act="bookorderreorderopen" data-task="' + esc(row.taskId) + '" data-item="' + Number(row.itemIndex) + '">다른 주문처로 다시 주문</button>' : '') +
      '</article>').join('') + '</div></details>';
}

function bookOrderRetryControl() {
  if (!session.isAdmin) return '';
  const failed = bookOrderRows.filter(row => row.stage === 'order_failed' && row.orderDelivery === 'scheduled_batch_v1');
  return (failed.length ? '<button class="btn btn-sm btn-ghost mt8" data-act="bookorderretryrejected"' +
    (bookOrderRetryBusy ? ' disabled' : '') + '>' + (bookOrderRetryBusy ? '재발송 접수 중…' : '실패 주문 문자 재발송') + '</button>' : '') +
    (bookOrderRetryMessage ? '<div class="hint mt8" role="status">' + esc(bookOrderRetryMessage) + '</div>' : '');
}

async function retryRejectedBookOrdersFromUi(button) {
  if (!session.isAdmin || bookOrderRetryBusy) return;
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  const failed = bookOrderRows.filter(row => row.stage === 'order_failed' && row.orderDelivery === 'scheduled_batch_v1');
  if (!failed.length) return toast('재발송할 실패 주문이 없습니다');
  if (!confirm('다음 실패 주문의 문자를 원래 주문처로 재발송할까요? 전화로 따로 주문한 건이 없는지 확인해 주세요.\n\n' +
      failed.map(row => bookVendorDisplayName(row.vendorName) + ' · ' + row.title).join('\n') +
      '\n\n이미 접수된 주문·취소된 주문은 서버에서 제외합니다.')) return;
  bookOrderRetryBusy = true;
  bookOrderRetryMessage = '재발송 접수 중입니다. 다시 누르지 않아도 됩니다.';
  button.disabled = true;
  try {
    const result = await sync.post('/book-order-send', {app: SYNC_APP, auth, action: 'retry-rejected'});
    const results = Array.isArray(result.results) ? result.results : [];
    bookOrderRetryMessage = results.length ? results.map(row =>
      (row.vendorName ? bookVendorDisplayName(row.vendorName) + ': ' : '') +
      (row.status === 'accepted' ? '문자 접수 완료 · 수신 결과 확인 중' : '처리 결과 확인 필요')).join(' / ') : '재발송할 실패 주문이 없습니다. 최신 주문 상태를 확인해 주세요.';
  } catch (error) {
    bookOrderRetryMessage = '재발송 결과 확인 필요 — ' + (error.message || error);
  } finally {
    bookOrderRetryBusy = false;
    await loadBookIssues(true);
    render();
  }
}

function openCancelledBookReorder(button) {
  const row = bookOrderRows.find(item => item.taskId === button.dataset.task && Number(item.itemIndex) === Number(button.dataset.item));
  if (!row || !(row.cancelledStudents || []).length) return toast('취소 기록을 다시 확인해 주세요');
  modal('다른 주문처로 다시 주문', '<div class="hint">' + esc(row.title) + ' · ' + Number(row.unitPrice || 0).toLocaleString('ko-KR') + '원/권</div>' +
    '<label class="field"><span class="fl">새 주문처</span><select class="in" data-reorder-vendor><option value="">주문처 선택</option>' +
    ['천재출판사','동아출판사','청암출판사','상형출판사','쿠팡'].filter(v => v !== row.vendorName).map(v => '<option value="' + esc(v) + '">' + esc(bookVendorDisplayName(v)) + '</option>').join('') + '</select></label>' +
    row.cancelledStudents.map(s => '<label class="book-order-picker-option"><input type="checkbox" data-reorder-student value="' + esc(s.id) + '"> ' + esc(staffStudentCompactLabel(s)) + '</label>').join('') +
    '<div class="hint">새 주문은 1단계에 등록됩니다. 문자 주문은 기존 예약 발송 흐름을 따릅니다.</div>',
    '<button class="btn btn-primary" data-act="bookorderreorderprepare" data-task="' + esc(row.taskId) + '" data-item="' + Number(row.itemIndex) + '">주문 내용 확인</button>');
}

function prepareCancelledBookReorder(button) {
  const row = bookOrderRows.find(item => item.taskId === button.dataset.task && Number(item.itemIndex) === Number(button.dataset.item));
  const vendor = String((document.querySelector('[data-reorder-vendor]') || {}).value || '');
  const ids = Array.from(document.querySelectorAll('[data-reorder-student]:checked')).map(el => String(el.value));
  if (!row || !vendor || !ids.length || ids.some(id => !(row.cancelledStudents || []).some(s => s.id === id))) return toast('새 주문처와 학생을 선택해 주세요');
  if (!(Number(row.unitPrice) > 0)) return toast('원 주문의 교재 금액을 먼저 확인해 주세요');
  batchVendorName = vendor; batchOrderTaskId = 'ord_' + uid(); batchOrderDraftMode = ''; batchOrderDraftVendorKey = '';
  openBookOrderFinalConfirmation('standard', [{bookId:row.bookId,title:row.title,unitPrice:row.unitPrice,studentIds:ids,
    ...(vendor === '쿠팡' ? {publisherName:''} : {})}]);
}

function viewBookIssues() {
  if (!bookIssueLoaded && !bookIssueLoading) setTimeout(() => loadBookIssues(false), 0);
  let h = '<section class="card book-issue-board"><div class="between"><div><h2 class="card-title">교재 주문 및 배송 현황</h2>' +
    '<div class="card-sub">단계를 누르면 해당 교재와 사용 학생이 아래에 펼쳐집니다. 접힌 화면에는 수량만 표시됩니다.</div></div>' +
    '<button class="btn btn-sm btn-ghost" data-act="bookissuerefresh">새로고침</button></div>' + bookOrderRetryControl();
  if (!bookIssueLoaded) h += '<div class="empty">주문·배송 현황을 불러오는 중…</div>';
  else if (bookIssueError) h += '<div class="hint mt8">현황을 불러오지 못했습니다 · ' + esc(bookIssueError) + '</div>';
  else h += '<div class="book-order-stages">' +
    bookOrderStageHtml('order_waiting', '1단계 · 주문대기', '저녁 8시 발송을 기다리는 교재가 없습니다.') +
    bookOrderStageHtml('order_result', '2단계 · 주문완료 / 주문실패', '저녁 8시 이후 주문 결과가 없습니다.') +
    bookOrderStageHtml('teacher_received', '3단계 · 선생님 수령', '선생님이 수령한 교재가 없습니다.') +
    bookOrderStageHtml('student_handed', '4단계 · 학생배부 완료', '학생 배부가 완료된 교재가 없습니다.') +
    (session.isAdmin && bookOrderRows.some(row => row.academyCorrectionNeeded)
      ? '<details class="book-order-stage" data-persist-key="academy-correction"><summary><b>아카 수정 필요</b></summary>' +
        bookOrderRows.filter(row => row.academyCorrectionNeeded).map(bookOrderRowHtml).join('') + '</details>' : '') +
    bookOrderCancellationHistoryHtml() + '</div>';
  h += '</section>';
  return h;
}

function bookOrderLinkBook(row) {
  const books = bookDb && Array.isArray(bookDb.books) ? bookDb.books : [];
  if (row && row.bookId) return books.find(book => String(book.id || '') === String(row.bookId)) || null;
  const title = String(row && row.title || '').trim();
  const matches = books.filter(book => String(book.title || '').trim() === title);
  return matches.length === 1 ? matches[0] : null;
}

function openBookOrderStudentLink(button) {
  const taskId = String(button.dataset.task || '');
  const itemIndex = Number(button.dataset.item);
  const row = bookOrderRows.find(item => String(item.taskId) === taskId && Number(item.itemIndex) === itemIndex);
  if (!row || !row.canLinkStudents) return toast('학생 연결이 필요한 주문 정보를 새로고침해 주세요');
  const book = bookOrderLinkBook(row);
  if (!book) return toast('외부교재DB에서 같은 이름의 교재를 하나로 확인할 수 없습니다. 관리자에게 교재 연결을 확인해 주세요');
  const students = orderStudentCandidates();
  if (!students.length) return toast('연결할 수 있는 현재 재원 학생이 없습니다');
  modal('학생 연결 — ' + row.title,
    '<div class="hint mb14">' + esc(bookOrderStudentScopeText()) + '에서 이 교재를 사용할 학생을 선택해 주세요. 학생 이름이 아닌 stable studentId로 연결되며, 선택 인원이 교재 수량이 됩니다.</div>' +
    '<div class="book-order-picker-list">' + students.map(student =>
      '<label class="book-order-picker-option"><input type="checkbox" data-order-link-student value="' + esc(student.id) + '">' +
      '<span>' + esc(student.name || '이름 미입력') + ' <small class="card-sub">' +
      esc(bookOrderStudentSchoolGradeLabel(student) || '학교·학년 미지정') + '</small></span></label>').join('') + '</div>',
    '<button class="btn btn-primary btn-block mt14" data-act="bookorderlinksave" data-task="' + esc(taskId) +
      '" data-item="' + itemIndex + '" data-book="' + esc(book.id) + '" data-task-updated="' + Number(row.taskUpdatedAt || 0) + '">학생 연결 저장</button>');
}

async function saveBookOrderStudentLink(button) {
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  const studentIds = Array.from(document.querySelectorAll('[data-order-link-student]:checked'))
    .map(input => String(input.value || '')).filter(Boolean);
  if (!studentIds.length) return toast('이 교재를 사용할 학생을 한 명 이상 선택해 주세요');
  button.disabled = true;
  try {
    await sync.post('/book-issue', { app: SYNC_APP, auth: auth, action: 'order_link',
      taskId: String(button.dataset.task || ''), itemIndex: Number(button.dataset.item),
      bookId: String(button.dataset.book || ''), studentIds: studentIds,
      expectedUpdatedAt: Number(button.dataset.taskUpdated) || 0 });
    closeModal();
    await loadBookIssues(true);
    toast('학생 연결을 저장했습니다 · 이제 수령완료를 처리할 수 있습니다');
  } catch (error) {
    button.disabled = false;
    toast('학생 연결 저장 실패 — ' + (error.message || error));
    loadBookIssues(true);
  }
}

async function transitionBookOrder(button) {
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  const next = String(button.dataset.next || '');
  if (next === 'receive' && !confirm('선생님이 이 교재를 실제로 수령했나요?')) return;
  if (next === 'hand' && !confirm('선택된 학생들에게 교재를 모두 배부했나요?')) return;
  if (next === 'academy_register' && !confirm('아카에 교재 등록을 완료했나요?')) return;
  if (next === 'academy_correct' && !confirm('아카플로우에서 취소·학생·금액 변경을 직접 수정했나요? 이 버튼은 아카플로우를 자동 수정하지 않습니다.')) return;
  button.disabled = true;
  try {
    const academy = next === 'academy_register' || next === 'academy_correct';
    await sync.post('/book-issue', { app: SYNC_APP, auth: auth, action: academy ? 'academy_transition' : 'order_transition',
      taskId: String(button.dataset.task || ''), itemIndex: Number(button.dataset.item),
      next: academy ? (next === 'academy_correct' ? 'correct' : 'register') : next,
      academyRevision: Number(button.dataset.academyRev) || 0, revision: Number(button.dataset.rev) || 0 });
    await loadBookIssues(true);
    if (next === 'academy_register') await loadCompletedBookCatalog(true);
    toast(next === 'receive' ? '수령완료로 저장했습니다' : next === 'hand' ? '배부완료로 저장했습니다' : next === 'academy_correct' ? '아카수정완료로 저장했습니다' : '아카등록완료로 저장했습니다');
  } catch (error) {
    button.disabled = false;
    toast('교재 단계 저장 실패 — ' + (error.message || error));
    loadBookIssues(true);
  }
}

async function transitionManualOnlineOrder(button) {
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  const result = String(button.dataset.result || '');
  if (!['completed', 'failed'].includes(result)) return toast('쿠팡 주문 결과를 다시 선택해 주세요');
  const question = result === 'completed'
    ? '쿠팡에서 이 교재의 주문을 실제로 완료했나요?'
    : '쿠팡 주문이 실패한 것으로 기록할까요?';
  if (!confirm(question)) return;
  const row = button.closest('.book-order-row');
  const controls = row ? Array.from(row.querySelectorAll('[data-act="bookordermanualresult"]')) : [button];
  controls.forEach(control => { control.disabled = true; });
  try {
    await sync.post('/book-issue', {
      app: SYNC_APP,
      auth,
      action: 'manual_online_result',
      taskId: String(button.dataset.task || ''),
      result,
      revision: Number(button.dataset.rev) || 0
    });
    await loadBookIssues(true);
    toast(result === 'completed' ? '쿠팡 주문완료로 저장했습니다' : '쿠팡 주문실패로 저장했습니다');
  } catch (error) {
    controls.forEach(control => { if (control.isConnected) control.disabled = false; });
    toast('쿠팡 주문 결과 저장 실패 — ' + (error.message || error));
    loadBookIssues(true);
  }
}

async function saveLegacyBookOrderPrice(button) {
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  const box = button.closest('.book-order-price-entry');
  const input = box && box.querySelector('[data-book-order-price-input]');
  const unitPrice = Number(input && input.value);
  if (!Number.isInteger(unitPrice) || unitPrice < 1 || unitPrice > 10000000) {
    if (input) input.focus();
    return toast('1원부터 1,000만원 사이의 권당 금액을 입력해 주세요');
  }
  if (!confirm('권당 ' + unitPrice.toLocaleString('ko-KR') + '원으로 저장할까요? 저장 후에는 변경할 수 없습니다.')) return;
  button.disabled = true;
  if (input) input.disabled = true;
  try {
    await sync.post('/book-issue', { app: SYNC_APP, auth: auth, action: 'order_price_set',
      taskId: String(button.dataset.task || ''), itemIndex: Number(button.dataset.item), unitPrice: unitPrice });
    await loadBookIssues(true);
    toast('교재 금액을 저장했습니다');
  } catch (error) {
    button.disabled = false;
    if (input) { input.disabled = false; input.focus(); }
    toast('교재 금액 저장 실패 — ' + (error.message || error));
    loadBookIssues(true);
  }
}

async function transitionBookIssue(button) {
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  const assignmentId = String(button.dataset.id || '');
  const next = String(button.dataset.next || '');
  let reason = '';
  if (button.dataset.reasonRequired === 'true') {
    reason = String(prompt(next === 'reissue' ? '인계를 취소하고 다시 출고하는 사유를 입력해 주세요' : '출고를 취소하는 사유를 입력해 주세요') || '').trim();
    if (!reason) return toast('취소·재출고 사유를 입력해 주세요');
  }
  bookIssueRestoreFocus = assignmentId;
  button.disabled = true;
  try {
    await sync.post('/book-issue', { app: SYNC_APP, auth: auth, action: 'transition', assignmentId: assignmentId,
      next: next, revision: Number(button.dataset.rev) || 0, reason: reason });
    await loadBookIssues(true);
    toast(next === 'handed' ? '학생 인계를 완료했습니다' : next === 'issued' || next === 'reissue' ? '보관함 출고로 기록했습니다' : '출고 상태를 저장했습니다');
  } catch (error) {
    bookIssueRestoreFocus = null;
    button.disabled = false;
    toast('출고 상태 저장 실패 — ' + (error.message || error));
    loadBookIssues(true);
  }
}

function viewLegacyBookCatalog() {
  if (!rosterDb) {
    if (!rosterErr && !rosterLoading) loadRoster();
    if (rosterErr) return '<div class="card alert"><div class="card-title">원생별 교재 정보를 불러오지 못했습니다</div>' +
      '<div class="card-sub">학생 배정과 진도를 0명으로 잘못 표시하지 않도록 교재 화면을 잠시 멈췄습니다.</div>' +
      '<button class="btn btn-sm btn-ghost mt14" data-act="rosterretry">다시 시도</button></div>';
    return '<div class="card"><div class="empty">원생별 교재 정보를 불러오는 중…</div></div>';
  }
  if (!bookDb && !bookDbErr) { loadBooks(); return '<div class="card"><div class="empty">교재 데이터를 불러오는 중…</div></div>'; }
  if (bookDbErr) return '<div class="card alert"><div class="empty">교재 데이터를 불러오지 못했습니다.<br><span class="muted">' + esc(bookDbErr) + '</span><br>' +
    '<button class="btn btn-sm btn-ghost mt14" data-act="bookretry">다시 시도</button></div></div>';

  let h = '<div class="card"><div class="card-title">외부교재DB</div>' +
    '<div class="card-sub">주문처(출판사) → 시리즈 → 세부 교재 순서로 묶었습니다. 주문처를 누르면 접고 펼칠 수 있고, 교재를 누르면 목차가 열립니다.<br>' +
    '시리즈명이 확인되지 않은 교재는 잘못 추정하지 않고 "기타·개별 교재"에 둡니다.<br>' +
    '개별 주문도 매일 저녁 8시에 출판사별 문자 한 통으로 자동 묶입니다. 여러 권을 한 번에 입력하려면 왼쪽 체크박스를 사용하세요.<br>' +
    '기준일 ' + esc(bookDb.updated || '') + ' · 교재 카드에서 수정 신청할 수 있습니다.</div>' +
    '<div class="book-search-row"><input class="in book-search" type="search" data-book-search-input aria-label="교재 검색" ' +
      'placeholder="교재명·시리즈·과목·학년·주문처 검색" value="' + esc(bookSearchQuery) + '">' +
      '<button type="button" class="btn btn-primary" data-act="booksearch">검색</button>' +
      '<button type="button" class="btn btn-ghost" data-act="booksearchclear">전체 보기</button></div>' +
    '<div class="small muted mt8" data-book-search-status role="status" aria-live="polite">전체 ' +
      (bookDb.books || []).length + '권</div>' +
    ((approvedBookAdditionsLoading || approvedBookEditsLoading) ? '<div class="hint mt8">주문처 분류 정보를 불러오는 중입니다.</div>' : '') +
    ((approvedBookAdditionsError || approvedBookEditsError) ? '<div class="hint mt8" style="color:var(--coral)">주문처 분류 정보를 모두 불러오지 못했습니다. ' +
      '<button type="button" class="btn btn-sm btn-ghost" data-act="bookoverlayretry">다시 불러오기</button></div>' : '') +
    '<button class="btn btn-sm btn-primary mt14" data-act="baopen">+ 새 교재 추가 신청</button></div>';

  if (session.isStaffLink && !session.isAdmin) h += viewOwnBookAddRequests() + viewOwnBookEditRequests();

  const searching = !!normalizeBookSearch(bookSearchQuery);
  const configuredVendors = bookDb.vendors || [];
  const configuredNames = new Set(configuredVendors.map(vendor => String(vendor.name || vendor)));
  const extraVendorNames = Array.from(new Set((bookDb.books || []).map(book => String(book.vendor || '').trim())
    .filter(name => name && !configuredNames.has(name))));
  const vendors = configuredVendors.concat(extraVendorNames.map(name => ({ name: name, type: 'other', brands: [] })));
  const byVendor = new Map(vendors.map(v => [v.name, []]));
  const unassigned = [];
  (bookDb.books || []).forEach(b => {
    const vendorName = String(b.vendor || '').trim();
    if (vendorName && byVendor.has(vendorName)) byVendor.get(vendorName).push(b);
    else unassigned.push(b);
  });

  const sections = vendors
    .map(v => ({ key: v.name, vend: v, books: byVendor.get(v.name) }))
    .filter(sec => sec.books.length);
  if (unassigned.length) sections.push({ key: UNASSIGNED_VENDOR_KEY, vend: null, books: unassigned });

  if (!sections.length) return h + '<div class="card"><div class="empty">등록된 교재가 없습니다.</div></div>';

  h += '<div class="card" data-book-search-empty hidden><div class="empty"><b>🔎</b>검색 결과가 없습니다.</div></div>';

  sections.forEach(sec => {
    const pending = sec.books.reduce((sum, b) => sum + bookPendingOrderCount(b), 0);
    const selectedHere = sec.books.filter(b => batchSelection.has(b.id));
    const closed = vendorClosed.has(sec.key);
    const vendorLabel = sec.vend ? bookVendorDisplayName(sec.vend) : '거래처 미등록';
    const selectedOutsideSearch = booksOutsideSearch(selectedHere, vendorLabel, bookSearchQuery);
    const brands = sec.vend && Array.isArray(sec.vend.brands) ? sec.vend.brands : [];
    h += '<section class="book-vendor" data-book-vendor data-closed="' + String(closed) + '">' +
      '<button type="button" class="card between book-vendor-toggle" data-act="vendortoggle" data-key="' + esc(sec.key) +
      '" aria-expanded="' + String(!closed) + '"' + (searching ? ' disabled' : '') + '>' +
      '<span class="book-vendor-copy"><span class="card-title">' + (sec.vend ? esc(bookVendorDisplayName(sec.vend)) : '거래처 미등록') +
        (sec.vend ? ' ' + vendorTypeBadge(sec.vend) : '') +
        (selectedHere.length ? ' <span class="tag">선택 ' + selectedHere.length + '</span>' : '') +
        (pending ? ' <span class="tag high">주문 진행 ' + pending + '</span>' : '') + '</span>' +
        '<span class="small muted">교재 ' + sec.books.length + '권' +
        (brands.length ? ' · ' + esc(brands.slice(0, 4).join('·')) + (brands.length > 4 ? ' 외' : '') : '') +
        '</span></span><span class="muted" data-book-vendor-arrow>' + (closed ? '▸' : '▾') + '</span></button>' +
      '<div class="book-vendor-body" data-book-vendor-body' + (closed ? ' hidden' : '') + '>';
    groupBooksBySeries(sec.books).forEach(group => {
      const selected = group.books.filter(book => batchSelection.has(book.id)).length;
      const groupPending = group.books.reduce((sum, book) => sum + bookPendingOrderCount(book), 0);
      const seriesKey = sec.key + '::' + group.name;
      const expanded = seriesExpansion.has(seriesKey)
        ? seriesExpansion.get(seriesKey) : true;
      h += '<section class="book-series" data-book-series data-expanded="' + String(expanded) + '">' +
        '<button type="button" class="between book-series-toggle" data-act="seriestoggle" data-key="' + esc(seriesKey) +
        '" aria-expanded="' + String(expanded) + '"' + (searching ? ' disabled' : '') + '>' +
        '<span class="book-series-title">' + esc(group.name) + ' <span class="pill">' + group.books.length + '권</span></span>' +
        '<span class="row" style="gap:6px">' +
          (selected ? '<span class="pill">선택 ' + selected + '</span>' : '') +
          (groupPending ? '<span class="pill warn">주문 ' + groupPending + '</span>' : '') +
          '<span class="muted" data-book-series-arrow>' + (expanded ? '▾' : '▸') + '</span></span></button>' +
        '<div data-book-series-body' + (expanded ? '' : ' hidden') + '>';
      group.books.forEach(book => {
        h += '<div class="book-entry" data-book-entry data-book-selected="' +
          String(batchSelection.has(book.id)) + '" data-book-search="' +
          esc(bookSearchText(book, sec.vend ? sec.vend.name : '거래처 미등록', group.name)) + '">' + bookCard(book) + '</div>';
      });
      h += '</div></section>';
    });
    if (selectedHere.length >= 2) {
      h += '<button class="btn btn-primary btn-block" data-act="bkbatch" data-key="' + esc(sec.key) + '">' +
        '선택한 ' + selectedHere.length + '권' +
        '<span data-book-batch-outside' + (selectedOutsideSearch ? '' : ' hidden') + '>' +
          (selectedOutsideSearch ? ' · 검색 밖 ' + selectedOutsideSearch + '권 포함' : '') + '</span>' +
        ' · 저녁 8시 발송 대기</button>';
    }
    h += '</div></section>';
  });
  return h;
}

function externalPublisherOptions() {
  return [{ value: EXTERNAL_PUBLISHER_UNLISTED, label: '목록에 없음', publisherName: '', vendorName: '쿠팡' }]
    .concat(EXTERNAL_BOOK_PUBLISHERS.slice().sort((a, b) =>
      a.publisherName.localeCompare(b.publisherName, 'ko') || a.vendorName.localeCompare(b.vendorName, 'ko'))
      .map(row => ({ value: row.publisherName, label: row.publisherName,
        publisherName: row.publisherName, vendorName: row.vendorName })));
}

function externalPublisherChoice(value) {
  return externalPublisherOptions().find(option => option.value === String(value || '')) || null;
}

const EXTERNAL_PUBLISHER_SAFE_ALIASES = new Map([
  ['비상교육', '비상'], ['미래엔', '미래앤'], ['쎄듀', '세듀']
]);
function canonicalExternalPublisherName(value) {
  const normalized = String(value || '').normalize('NFKC').replace(/\s+/g, '').trim();
  const exact = EXTERNAL_BOOK_PUBLISHERS.find(row =>
    row.publisherName.normalize('NFKC').replace(/\s+/g, '') === normalized);
  return exact ? exact.publisherName : EXTERNAL_PUBLISHER_SAFE_ALIASES.get(normalized) || '';
}

function externalCatalogBooks(publisherName) {
  const wanted = String(publisherName || '').normalize('NFKC').trim();
  const rows = [];
  const verifiedIds = new Set();
  (Array.isArray(completedBookCatalog) ? completedBookCatalog : []).forEach(row => {
    if (!row || row.verificationStatus !== 'verified') return;
    const bookId = String(row.bookId || row.id || '').trim();
    if (bookId) verifiedIds.add(bookId);
    rows.push({
      bookId, title: String(row.title || ''), publisherName: String(row.publisherName || ''),
      selectedPublisherName: String(row.selectedPublisherName || ''), vendorName: String(row.vendorName || ''), source: 'completed'
    });
  });
  (((bookDb && bookDb.books) || [])).forEach(row => {
    const bookId = String(row && (row.bookId || row.id) || '').trim();
    if (!row || row.source === 'completed' || verifiedIds.has(bookId)) return;
    rows.push({
      bookId, title: String(row.title || ''),
      publisherName: String(row.publisherName || row.brand || row.publisher || ''),
      selectedPublisherName: '', vendorName: String(row.vendorName || row.vendor || ''), source: row.source || 'bookDb'
    });
  });
  const fixedPublishers = new Set(EXTERNAL_BOOK_PUBLISHERS.map(row => row.publisherName));
  const byId = new Map();
  rows.forEach(row => {
    const publisher = row.publisherName.normalize('NFKC').trim();
    const selectedPublisher = row.selectedPublisherName.normalize('NFKC').trim();
    const verifiedPublisher = canonicalExternalPublisherName(publisher);
    const groupPublisher = row.source === 'completed'
      ? verifiedPublisher : canonicalExternalPublisherName(publisher);
    const matches = wanted ? groupPublisher === wanted : row.source === 'completed'
      ? groupPublisher === '' : !fixedPublishers.has(groupPublisher) && row.vendorName === '쿠팡';
    if (!matches) return;
    const title = row.title.normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (!row.bookId || !title) return;
    if (!byId.has(row.bookId)) byId.set(row.bookId, { bookId: row.bookId, title, publisherName: publisher,
      selectedPublisherName: selectedPublisher, vendorName: row.vendorName, source: row.source });
  });
  return Array.from(byId.values()).sort((a, b) =>
    a.title.localeCompare(b.title, 'ko') || a.bookId.localeCompare(b.bookId));
}

async function stableExternalBookId(publisherName, title) {
  const publisher = String(publisherName || EXTERNAL_PUBLISHER_UNLISTED).normalize('NFKC').trim();
  const normalizedTitle = String(title || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([publisher, normalizedTitle])));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return 'EXT_' + hex.slice(0, 48);
}

function externalBookDraftStudents() {
  const candidates = new Map(orderStudentCandidates().map(student => [String(student.id), student]));
  return (Array.isArray(externalBookDraft.studentIds) ? externalBookDraft.studentIds : [])
    .map(id => candidates.get(String(id))).filter(Boolean);
}

function externalBookOrderReady() {
  const publisher = externalPublisherChoice(externalBookDraft.publisherValue);
  const students = externalBookDraftStudents();
  const price = Number(externalBookDraft.unitPrice);
  const bookReady = externalBookDraft.bookValue === EXTERNAL_BOOK_DIRECT
    ? !!String(externalBookDraft.title || '').trim()
    : !!externalBookDraft.bookId && !!externalBookDraft.title;
  return !!(publisher && publisher.vendorName && bookReady && Array.isArray(externalBookDraft.studentIds) &&
    externalBookDraft.studentIds.length && students.length === externalBookDraft.studentIds.length &&
    Number.isInteger(price) && price >= 1 && price <= 10000000);
}

function externalBookOrderOptionsHtml() {
  if (!completedBookCatalogLoaded && !completedBookCatalogLoading) setTimeout(() => loadCompletedBookCatalog(false), 0);
  const publisher = externalPublisherChoice(externalBookDraft.publisherValue);
  const books = publisher ? externalCatalogBooks(publisher.publisherName) : [];
  const selectedBook = books.find(book => book.bookId === externalBookDraft.bookValue) || null;
  const direct = externalBookDraft.bookValue === EXTERNAL_BOOK_DIRECT;
  const students = orderStudentCandidates();
  const quantity = Array.isArray(externalBookDraft.studentIds) ? externalBookDraft.studentIds.length : 0;
  const unitPrice = Number(externalBookDraft.unitPrice);
  const total = Number.isInteger(unitPrice) && unitPrice > 0 && quantity ? unitPrice * quantity : 0;
  let h = '<div class="field"><label class="fl" for="externalPublisher">출판사</label>' +
    '<select class="in" id="externalPublisher" data-external-publisher' + (externalBookSubmitting ? ' disabled' : '') + '>' +
      '<option value="">출판사를 선택하세요</option>' + externalPublisherOptions().map(option =>
        '<option value="' + esc(option.value) + '"' + (option.value === externalBookDraft.publisherValue ? ' selected' : '') + '>' +
          esc(option.label) + '</option>').join('') + '</select>' +
      '<div class="small muted mt8">출판사가 보이지 않으면 ‘목록에 없음’을 선택하세요.</div></div>';
  if (publisher) {
    h += '<div class="field"><span class="fl">자동 주문처</span>' +
      '<output class="in" data-external-vendor>' + esc(bookVendorDisplayName(publisher.vendorName)) + '</output>' +
      '<div class="small muted mt8">선택한 출판사에 따라 자동 연결됩니다.</div></div>' +
      '<div class="field"><label class="fl" for="externalBook">교재 선택</label><select class="in" id="externalBook" data-external-book data-direct-value="__direct__"' +
        (externalBookSubmitting ? ' disabled' : '') + '><option value="">교재를 선택하세요</option>' +
        '<option value="' + EXTERNAL_BOOK_DIRECT + '"' + (externalBookDraft.bookValue === EXTERNAL_BOOK_DIRECT ? ' selected' : '') +
          '>외부교재DB에 없음 · 직접 입력</option>' + books.map(book => '<option value="' + esc(book.bookId) + '"' +
          (externalBookDraft.bookValue === book.bookId ? ' selected' : '') + '>' + esc(book.title) + '</option>').join('') +
        '</select></div>';
    if (direct) {
      h += '<div class="field"><label class="fl" for="externalBookTitle">교재 이름</label>' +
        '<input class="in" id="externalBookTitle" data-external-title maxlength="160" autocomplete="off" placeholder="교재 이름 직접 입력" value="' +
          esc(externalBookDraft.title) + '"' + (externalBookSubmitting ? ' disabled' : '') + '></div>';
    } else if (selectedBook) {
      h += '<div class="hint"><b>선택 교재</b><br>' + esc(externalBookDraft.title || '교재 정보를 다시 선택해 주세요') + '</div>';
    }
  }
  if (publisher && (direct || selectedBook)) {
    h += '<div class="field mt14"><label class="fl" for="externalUnitPrice">교재 금액 (1권 기준)</label>' +
      '<input class="in" id="externalUnitPrice" type="number" min="1" max="10000000" step="100" inputmode="numeric" ' +
        'data-external-unit-price value="' + esc(externalBookDraft.unitPrice) + '" placeholder="예: 15000"' +
        (externalBookSubmitting ? ' disabled' : '') + '></div>' +
      '<fieldset class="book-order-picker"><legend class="fl" style="padding:11px">사용 학생 선택 · ' +
        esc(bookOrderStudentScopeText()) + ' · 선택 인원이 주문 수량</legend><div class="book-order-picker-list">' +
        (students.length ? students.map(student => '<label class="book-order-picker-option"><input type="checkbox" data-external-student value="' +
          esc(student.id) + '"' + (externalBookDraft.studentIds.includes(String(student.id)) ? ' checked' : '') +
          (externalBookSubmitting ? ' disabled' : '') + '><span>' + esc(student.name || '이름 미입력') +
          ' <small class="card-sub">' + esc(bookOrderStudentSchoolGradeLabel(student) || '학교·학년 미지정') +
          '</small></span></label>').join('') :
          '<div class="hint">연결할 수 있는 현재 재원 학생이 없습니다.</div>') + '</div></fieldset>' +
      '<div class="small muted mt8" data-external-order-total>' + (total
        ? quantity + '권 · 합계 ' + total.toLocaleString('ko-KR') + '원' : '학생과 권당 금액을 확인해 주세요.') + '</div>' +
      '<button class="btn btn-primary btn-block mt14" data-act="externalbookorder"' +
        (externalBookOrderReady() && !externalBookSubmitting ? '' : ' disabled') + '>주문하기</button>';
  }
  if (completedBookCatalogLoading) h += '<div class="hint mt8">아카등록 완료 외부교재DB를 불러오는 중입니다.</div>';
  if (completedBookCatalogError) h += '<div class="hint mt8" style="color:var(--coral)">외부교재DB를 불러오지 못했습니다. ' +
    '<button class="btn btn-sm btn-ghost" data-act="bookcatalogrefresh">다시 불러오기</button></div>';
  return h;
}

function syncExternalBookOrderUi() {
  document.querySelectorAll('[data-external-publisher], [data-external-book], [data-external-title], [data-external-student], [data-external-unit-price]')
    .forEach(control => { control.disabled = externalBookSubmitting; });
  const button = document.querySelector('[data-act="externalbookorder"]');
  if (button) button.disabled = externalBookSubmitting || !externalBookOrderReady();
  const quantity = Array.isArray(externalBookDraft.studentIds) ? externalBookDraft.studentIds.length : 0;
  const unitPrice = Number(externalBookDraft.unitPrice);
  const total = document.querySelector('[data-external-order-total]');
  if (total) total.textContent = Number.isInteger(unitPrice) && unitPrice > 0 && quantity
    ? quantity + '권 · 합계 ' + (unitPrice * quantity).toLocaleString('ko-KR') + '원'
    : '학생과 권당 금액을 확인해 주세요.';
}

async function submitExternalBookOrder(button, confirmed) {
  if (externalBookSubmitting) return;
  const publisher = externalPublisherChoice(externalBookDraft.publisherValue);
  const title = String(externalBookDraft.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const unitPrice = Number(externalBookDraft.unitPrice);
  if (!publisher || !title || !Array.isArray(externalBookDraft.studentIds) || !externalBookDraft.studentIds.length ||
      !Number.isInteger(unitPrice) || unitPrice < 1 || unitPrice > 10000000) {
    return toast('출판사, 교재, 학생, 권당 금액을 모두 확인해 주세요');
  }
  const currentIds = new Set(orderStudentCandidates().map(student => String(student.id)));
  if (externalBookDraft.studentIds.some(id => !currentIds.has(String(id)))) {
    return toast('현재 원생 명단에서 연결 학생을 다시 확인해 주세요');
  }
  let bookId = String(externalBookDraft.bookId || '');
  if (externalBookDraft.bookValue === EXTERNAL_BOOK_DIRECT) bookId = await stableExternalBookId(publisher.publisherName, title);
  if (!bookId) return toast('외부교재DB에서 교재를 다시 선택해 주세요');
  if (!externalBookDraft.taskId) externalBookDraft.taskId = 'ord_' + uid();
  const items = [{ bookId, title, publisherName: publisher.publisherName,
    studentIds: externalBookDraft.studentIds.slice(), unitPrice }];
  if (!confirmed) {
    const activeIds = activeBookOrderStudentIds(bookId, externalBookDraft.taskId);
    if (items[0].studentIds.some(id => activeIds.has(String(id)))) {
      return toast('선택한 학생 중 같은 교재 주문이 이미 진행 중인 학생이 있습니다 — 주문 현황을 확인해 주세요');
    }
    batchVendorName = publisher.vendorName;
    batchOrderTaskId = externalBookDraft.taskId;
    openBookOrderFinalConfirmation('external', items);
    return;
  }
  externalBookSubmitting = true;
  batchVendorName = publisher.vendorName;
  batchOrderTaskId = externalBookDraft.taskId;
  document.querySelectorAll('[data-external-publisher], [data-external-book], [data-external-title], [data-external-unit-price], [data-external-student]')
    .forEach(control => { control.disabled = true; });
  const success = await submitBookOrder(items, button, true);
  externalBookSubmitting = false;
  if (success) externalBookDraft = emptyExternalBookDraft();
  render();
  return success;
}

function internalBookOption(productCode) {
  return INTERNAL_BOOK_OPTIONS.find(option => option.productCode === String(productCode || '')) || null;
}

function internalBookHasVolume(option) {
  return !!(option && Number.isInteger(option.maxVolume) && option.maxVolume > 0);
}

function internalBookValidVolume(option, value) {
  const volume = Number(value);
  return internalBookHasVolume(option) && /^\d+$/.test(String(value == null ? '' : value)) &&
    Number.isInteger(volume) && volume >= 1 && volume <= option.maxVolume ? volume : null;
}

function internalBookSelectedVolume(option) {
  return internalBookValidVolume(option, internalBookVolume);
}

function internalBookUnitPrice(option, volume) {
  const selectedVolume = internalBookHasVolume(option) ? internalBookValidVolume(option, volume) : null;
  if (!option || (internalBookHasVolume(option) && !selectedVolume)) return null;
  return option.volumePrices && Object.prototype.hasOwnProperty.call(option.volumePrices, selectedVolume)
    ? option.volumePrices[selectedVolume] : option.price;
}

function internalBookPriceLabel(option, volume) {
  const price = internalBookUnitPrice(option, volume);
  if (price != null) return price.toLocaleString('ko-KR') + '원';
  return option && !option.volumePrices ? option.price.toLocaleString('ko-KR') + '원' : '권번호 선택';
}

function internalBookTitle(option, volume) {
  if (!option) return '';
  if (option.family === 'reading') return '독해창 ' + option.label + ' ' + volume + '권';
  if (option.family === 'logic') return '논리와 상상 ' + option.label + ' ' + volume + '권';
  if (option.family === 'vocabulary') return '어휘가 독해다 ' + option.label;
  return '스터디포스 ' + option.label;
}

function internalBookDraftStudents() {
  if (!internalBookDraft || !Array.isArray(internalBookDraft.studentIds)) return [];
  const candidates = new Map(orderStudentCandidates().map(student => [String(student.id), student]));
  return internalBookDraft.studentIds.map(id => candidates.get(String(id))).filter(Boolean);
}

function internalBookFamilyDetails(family, title, body) {
  return '<details class="internal-book-family" data-persist-key="book-order-internal-' + esc(family) + '"><summary><span>' +
    esc(title) + '</span><span class="book-order-kind-state" aria-hidden="true"><span class="when-closed">펼치기</span>' +
    '<span class="when-open">접기</span></span></summary><div class="internal-book-family-body">' + body + '</div></details>';
}

function internalBookSimpleOptionsHtml(family) {
  return INTERNAL_BOOK_OPTIONS.filter(option => option.family === family).map(option =>
    '<label class="internal-book-option' + (internalBookOptionCode === option.productCode ? ' is-selected' : '') + '">' +
      '<span class="internal-book-option-main"><input type="radio" name="internal-book-option" data-internal-book-option value="' +
        esc(option.productCode) + '"' + (internalBookOptionCode === option.productCode ? ' checked' : '') +
        (internalBookSubmitting ? ' disabled' : '') + '><span>' + esc(option.label) + '</span></span>' +
      '<span class="internal-book-option-price">' + option.price.toLocaleString('ko-KR') + '원</span></label>').join('');
}

function internalBookVolumeOptionsHtml(family) {
  return INTERNAL_BOOK_OPTIONS.filter(option => option.family === family && internalBookHasVolume(option)).map(option => {
    const selected = internalBookOptionCode === option.productCode;
    const selectedVolume = selected ? internalBookSelectedVolume(option) : null;
    const choices = Array.from({ length: option.maxVolume }, (_, index) => index + 1);
    return '<div class="internal-book-option has-volume' + (selected ? ' is-selected' : '') + '">' +
      '<label class="internal-book-option-main"><input type="radio" name="internal-book-option" data-internal-book-option value="' +
        esc(option.productCode) + '"' + (selected ? ' checked' : '') + (internalBookSubmitting ? ' disabled' : '') +
        '><span>' + esc(option.label) + '</span></label>' +
      '<select class="in" data-internal-book-volume data-product-code="' + esc(option.productCode) + '" aria-label="' +
        esc(option.label) + ' 권번호"' + (internalBookSubmitting ? ' disabled' : '') + '><option value="">권번호 선택</option>' +
        choices.map(volume => '<option value="' + volume + '"' + (selected && Number(internalBookVolume) === volume ? ' selected' : '') +
          '>' + volume + '권' + (family === 'logic' ? ' · ' + internalBookPriceLabel(option, volume) : '') + '</option>').join('') + '</select>' +
      '<span class="internal-book-option-price" data-internal-book-price aria-live="polite">' + internalBookPriceLabel(option, selectedVolume) + '</span></div>';
  }).join('');
}

function internalBookOrderSummaryHtml() {
  if (!internalBookDraft) return '<div class="hint mt8" data-internal-book-summary>교재를 고른 뒤 학생을 연결해 주세요.</div>';
  const option = internalBookOption(internalBookDraft.productCode);
  const price = internalBookUnitPrice(option, internalBookDraft.volume);
  const students = internalBookDraftStudents();
  return '<div class="bound-book-link-summary" data-internal-book-summary role="status"><div class="between"><div><b>' +
    esc(internalBookTitle(option, internalBookDraft.volume)) + '</b><div class="small muted mt8">권당 ' +
    (price != null ? price.toLocaleString('ko-KR') + '원' : '가격 확인 필요') + ' · ' + internalBookDraft.studentIds.length +
    '권</div></div><span class="pill ok">학생 연결 완료</span></div><div class="book-order-student-list">' +
    (students.length ? students.map(student => '<span class="book-order-student">' +
      esc(staffStudentCompactLabel(student, '이름 미입력')) + '</span>').join('') :
      '<span class="small muted">현재 원생 명단에서 연결 학생을 다시 확인해 주세요.</span>') + '</div></div>';
}

function internalBookOrderOptionsHtml() {
  const option = internalBookOption(internalBookOptionCode);
  const volume = internalBookSelectedVolume(option);
  const students = internalBookDraftStudents();
  const selectionReady = !!(option && (!internalBookHasVolume(option) || volume));
  const ready = !!(internalBookDraft && option && internalBookDraft.productCode === option.productCode &&
    selectionReady && (!internalBookHasVolume(option) || Number(internalBookDraft.volume) === volume) && internalBookDraft.studentIds.length &&
    students.length === internalBookDraft.studentIds.length);
  return '<div class="internal-book-families">' +
    internalBookFamilyDetails('reading', '독해창', internalBookVolumeOptionsHtml('reading')) +
    internalBookFamilyDetails('logic', '논리와 상상', internalBookVolumeOptionsHtml('logic')) +
    internalBookFamilyDetails('vocabulary', '어휘가 독해다', internalBookSimpleOptionsHtml('vocabulary')) +
    internalBookFamilyDetails('studyforce', '스터디포스', internalBookSimpleOptionsHtml('studyforce')) + '</div>' +
    '<div class="bound-book-actions"><button class="btn btn-ghost" data-act="internalbookstudentopen"' +
      (selectionReady && !internalBookSubmitting ? '' : ' disabled') + '>학생 연결하기</button>' +
    '<button class="btn btn-primary" data-act="internalbookordersubmit"' +
      (ready && !internalBookSubmitting ? '' : ' disabled') + '>주문하기</button></div>' + internalBookOrderSummaryHtml();
}

function syncInternalBookOrderUi() {
  const option = internalBookOption(internalBookOptionCode);
  const volume = internalBookSelectedVolume(option);
  const students = internalBookDraftStudents();
  const selectionReady = !!(option && (!internalBookHasVolume(option) || volume));
  const ready = !!(internalBookDraft && option && internalBookDraft.productCode === option.productCode &&
    selectionReady && (!internalBookHasVolume(option) || Number(internalBookDraft.volume) === volume) &&
    internalBookDraft.studentIds.length && students.length === internalBookDraft.studentIds.length);
  document.querySelectorAll('[data-internal-book-option]').forEach(input => {
    input.checked = input.value === internalBookOptionCode;
    input.disabled = internalBookSubmitting;
    input.closest('.internal-book-option')?.classList.toggle('is-selected', input.checked);
  });
  document.querySelectorAll('[data-internal-book-volume]').forEach(select => {
    const rowOption = internalBookOption(select.dataset.productCode);
    const selected = rowOption && rowOption.productCode === internalBookOptionCode;
    select.value = selected && volume ? String(volume) : '';
    select.disabled = internalBookSubmitting;
    const price = select.closest('.internal-book-option')?.querySelector('[data-internal-book-price]');
    if (price) price.textContent = internalBookPriceLabel(rowOption, selected ? volume : null);
  });
  const link = document.querySelector('[data-act="internalbookstudentopen"]');
  const submit = document.querySelector('[data-act="internalbookordersubmit"]');
  if (link) link.disabled = !selectionReady || internalBookSubmitting;
  if (submit) submit.disabled = !ready || internalBookSubmitting;
  const summary = document.querySelector('[data-internal-book-summary]');
  if (summary) summary.outerHTML = internalBookOrderSummaryHtml();
}

function syncInternalBookStudentLinkButton() {
  const button = document.querySelector('[data-act="internalbookstudentlinksave"]');
  if (button) button.disabled = document.querySelectorAll('[data-internal-book-student]:checked').length < 1;
}

function openInternalBookStudentModal() {
  const option = internalBookOption(internalBookOptionCode);
  const volume = internalBookSelectedVolume(option);
  if (!option || (internalBookHasVolume(option) && !volume)) return toast('내부교재와 권번호를 확인해 주세요');
  const students = orderStudentCandidates();
  if (!students.length) return toast('연결할 수 있는 현재 재원 학생이 없습니다');
  const previous = internalBookDraft && internalBookDraft.productCode === option.productCode &&
    Number(internalBookDraft.volume || 0) === Number(volume || 0) ? internalBookDraft : null;
  const selectedIds = new Set(previous && Array.isArray(previous.studentIds) ? previous.studentIds.map(String) : []);
  modal('학생 연결 — ' + internalBookTitle(option, volume),
    '<div class="hint mb14"><b>권당 ' + internalBookPriceLabel(option, volume) + '</b><br>사용할 학생을 한 명 이상 선택해 주세요.</div>' +
    '<fieldset class="book-order-picker"><legend class="fl" style="padding:11px">학생 선택 · ' + esc(bookOrderStudentScopeText()) + '</legend>' +
      '<div class="book-order-picker-list">' + students.map(student =>
        '<label class="book-order-picker-option"><input type="checkbox" data-internal-book-student value="' + esc(student.id) + '"' +
          (selectedIds.has(String(student.id)) ? ' checked' : '') + '><span>' + esc(student.name || '이름 미입력') +
          ' <small class="card-sub">' + esc(bookOrderStudentSchoolGradeLabel(student) || '학교·학년 미지정') +
          '</small></span></label>').join('') + '</div></fieldset>',
    '<button class="btn btn-primary btn-block mt14" data-act="internalbookstudentlinksave"' +
      (selectedIds.size ? '' : ' disabled') + '>학생 연결 완료</button>');
}

function saveInternalBookStudentLink() {
  const option = internalBookOption(internalBookOptionCode);
  const volume = internalBookSelectedVolume(option);
  const studentIds = Array.from(document.querySelectorAll('[data-internal-book-student]:checked'))
    .map(input => String(input.value || '')).filter(Boolean);
  if (!option || (internalBookHasVolume(option) && !volume)) return toast('내부교재와 권번호를 다시 확인해 주세요');
  if (!studentIds.length) return toast('이 교재를 사용할 학생을 한 명 이상 선택해 주세요');
  const sameDraft = internalBookDraft && internalBookDraft.productCode === option.productCode &&
    Number(internalBookDraft.volume || 0) === Number(volume || 0) &&
    JSON.stringify(internalBookDraft.studentIds) === JSON.stringify(studentIds);
  internalBookDraft = { productCode: option.productCode, volume: volume || '', studentIds,
    taskId: sameDraft ? String(internalBookDraft.taskId || '') : '' };
  closeModal();
  syncInternalBookOrderUi();
  toast(studentIds.length + '명 연결 완료 · 주문하기를 눌러 주세요');
}

async function submitInternalBookOrder(button, confirmed) {
  if (internalBookSubmitting) return false;
  const draft = internalBookDraft;
  const option = draft && internalBookOption(draft.productCode);
  const volume = option && internalBookHasVolume(option) ? internalBookValidVolume(option, draft.volume) : null;
  if (!draft || !option || option.productCode !== internalBookOptionCode ||
      (internalBookHasVolume(option) && (!volume || volume !== internalBookSelectedVolume(option))) ||
      !Array.isArray(draft.studentIds) || !draft.studentIds.length) {
    return toast('내부교재와 권번호, 연결 학생을 다시 확인해 주세요');
  }
  const currentStudentIds = new Set(orderStudentCandidates().map(student => String(student.id)));
  if (draft.studentIds.some(id => !currentStudentIds.has(String(id)))) return toast('현재 원생 명단에서 연결 학생을 다시 확인해 주세요');
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  if (!draft.taskId) draft.taskId = 'ord_' + uid();
  const item = { title: internalBookTitle(option, volume), unitPrice: internalBookUnitPrice(option, volume), studentIds: draft.studentIds.slice() };
  if (!confirmed) {
    openBookOrderFinalConfirmation('internal', [item]);
    return false;
  }
  internalBookSubmitting = true;
  syncInternalBookOrderUi();
  if (button) button.disabled = true;
  try {
    const result = await sync.post('/book-order', { app: SYNC_APP, auth, action: 'create_internal', taskId: draft.taskId,
      productCode: draft.productCode, ...(internalBookHasVolume(option) ? { volume } : {}), studentIds: draft.studentIds });
    if (!result.task || result.task.id !== draft.taskId || result.task.orderDelivery !== 'internal_book_v1' ||
        Number(result.task.orderIdentityVersion) !== 1) throw new Error('서버의 내부교재 주문 등록 결과를 확인하지 못했습니다');
    internalBookOptionCode = ''; internalBookVolume = ''; internalBookDraft = null; internalBookSubmitting = false;
    bookIssueLoaded = false; bookIssueError = '';
    closeModal(); render();
    await loadBookIssues(true);
    toast('내부교재 주문 완료 · 3단계 선생님 수령에서 확인해 주세요');
    return true;
  } catch (error) {
    internalBookSubmitting = false;
    if (button && button.isConnected) button.disabled = false;
    render();
    toast('내부교재 주문 실패 — ' + String(error && error.message || error));
    return false;
  }
}

function boundBookOption(productCode) {
  return BOUND_BOOK_OPTIONS.find(option => option.productCode === String(productCode || '')) || null;
}

function boundBookDraftStudents() {
  if (!boundBookDraft || !Array.isArray(boundBookDraft.studentIds)) return [];
  const candidates = new Map(orderStudentCandidates().map(student => [String(student.id), student]));
  return boundBookDraft.studentIds.map(id => candidates.get(String(id))).filter(Boolean);
}

function boundBookOrderSummaryHtml() {
  if (!boundBookDraft) return '<div class="hint mt8" data-bound-book-summary>가격 항목을 고른 뒤 학생을 연결해 주세요.</div>';
  const option = boundBookOption(boundBookDraft.productCode);
  const students = boundBookDraftStudents();
  return '<div class="bound-book-link-summary" data-bound-book-summary role="status"><div class="between"><div><b>' +
    esc(boundBookDraft.title) + '</b><div class="small muted mt8">' + esc(option ? option.label : '가격 항목 확인 필요') +
    ' · ' + boundBookDraft.studentIds.length + '권</div></div><span class="pill ok">학생 연결 완료</span></div>' +
    '<div class="book-order-student-list">' + (students.length ? students.map(student =>
      '<span class="book-order-student">' + esc(staffStudentCompactLabel(student, '이름 미입력')) + '</span>').join('') :
      '<span class="small muted">현재 원생 명단에서 연결 학생을 다시 확인해 주세요.</span>') + '</div></div>';
}

function boundBookOrderOptionsHtml() {
  const selected = boundBookOption(boundBookOptionCode);
  const linkedStudents = boundBookDraftStudents();
  const ready = !!(boundBookDraft && selected && boundBookDraft.productCode === selected.productCode &&
    boundBookDraft.title && Array.isArray(boundBookDraft.studentIds) && boundBookDraft.studentIds.length &&
    linkedStudents.length === boundBookDraft.studentIds.length);
  return '<fieldset class="bound-book-options"><legend class="sr-only">제본교재 가격 항목 한 가지 선택</legend>' +
    BOUND_BOOK_OPTIONS.map(option => '<label class="bound-book-option' +
      (option.productCode === boundBookOptionCode ? ' is-selected' : '') + '"><input type="radio" name="bound-book-option" ' +
      'data-bound-book-option value="' + esc(option.productCode) + '"' +
      (option.productCode === boundBookOptionCode ? ' checked' : '') + (boundBookSubmitting ? ' disabled' : '') +
      '><span>' + esc(option.label) + '</span></label>').join('') +
    '</fieldset><div class="bound-book-actions"><button class="btn btn-ghost" data-act="boundbookstudentopen"' +
      (selected && !boundBookSubmitting ? '' : ' disabled') + '>학생 연결하기</button>' +
    '<button class="btn btn-primary" data-act="boundbookordersubmit"' +
      (ready && !boundBookSubmitting ? '' : ' disabled') + '>주문하기</button></div>' + boundBookOrderSummaryHtml();
}

function syncBoundBookStudentLinkButton() {
  const title = document.querySelector('[data-bound-book-title]');
  const button = document.querySelector('[data-act="boundbookstudentlinksave"]');
  if (!button) return;
  const selected = document.querySelectorAll('[data-bound-book-student]:checked').length;
  button.disabled = !title || !String(title.value || '').trim() || selected < 1;
}

function openBoundBookStudentModal() {
  const option = boundBookOption(boundBookOptionCode);
  if (!option) return toast('제본교재 가격 항목을 한 가지 선택해 주세요');
  const students = orderStudentCandidates();
  if (!students.length) return toast('연결할 수 있는 현재 재원 학생이 없습니다');
  const previous = boundBookDraft && boundBookDraft.productCode === option.productCode ? boundBookDraft : null;
  const selectedIds = new Set(previous && Array.isArray(previous.studentIds) ? previous.studentIds.map(String) : []);
  modal('학생 연결 — 제본교재',
    '<div class="hint mb14"><b>' + esc(option.label) + '</b><br>교재 이름을 입력하고 사용할 학생을 한 명 이상 선택해 주세요.</div>' +
    '<div class="field"><label class="fl" for="boundBookTitle">교재 이름</label>' +
      '<input class="in" id="boundBookTitle" data-bound-book-title maxlength="160" autocomplete="off" ' +
      'placeholder="예: 중간고사 수학 대비 제본" value="' + esc(previous ? previous.title : '') + '"></div>' +
    '<fieldset class="book-order-picker"><legend class="fl" style="padding:11px">학생 선택 · ' + esc(bookOrderStudentScopeText()) + '</legend>' +
      '<div class="book-order-picker-list">' + students.map(student =>
        '<label class="book-order-picker-option"><input type="checkbox" data-bound-book-student value="' + esc(student.id) + '"' +
          (selectedIds.has(String(student.id)) ? ' checked' : '') + '><span>' + esc(student.name || '이름 미입력') +
          ' <small class="card-sub">' + esc(bookOrderStudentSchoolGradeLabel(student) || '학교·학년 미지정') +
          '</small></span></label>').join('') + '</div></fieldset>',
    '<button class="btn btn-primary btn-block mt14" data-act="boundbookstudentlinksave"' +
      (previous && previous.title && selectedIds.size ? '' : ' disabled') + '>학생 연결 완료</button>');
  requestAnimationFrame(() => document.querySelector('[data-bound-book-title]')?.focus());
}

function saveBoundBookStudentLink() {
  const option = boundBookOption(boundBookOptionCode);
  const titleInput = document.querySelector('[data-bound-book-title]');
  const title = String(titleInput && titleInput.value || '').normalize('NFKC').trim();
  const studentIds = Array.from(document.querySelectorAll('[data-bound-book-student]:checked'))
    .map(input => String(input.value || '')).filter(Boolean);
  if (!option) return toast('제본교재 가격 항목을 다시 선택해 주세요');
  if (!title || title.length > 160) {
    if (titleInput) titleInput.focus();
    return toast('교재 이름을 160자 이내로 입력해 주세요');
  }
  if (!studentIds.length) return toast('이 교재를 사용할 학생을 한 명 이상 선택해 주세요');
  const sameDraft = boundBookDraft && boundBookDraft.productCode === option.productCode &&
    boundBookDraft.title === title && JSON.stringify(boundBookDraft.studentIds) === JSON.stringify(studentIds);
  boundBookDraft = {
    productCode: option.productCode,
    title,
    studentIds,
    taskId: sameDraft ? String(boundBookDraft.taskId || '') : ''
  };
  closeModal();
  render();
  toast(studentIds.length + '명 연결 완료 · 주문하기를 눌러 주세요');
}

async function submitBoundBookOrder(button, confirmed) {
  if (boundBookSubmitting) return false;
  const draft = boundBookDraft;
  const option = draft && boundBookOption(draft.productCode);
  if (!draft || !option || option.productCode !== boundBookOptionCode || !draft.title ||
      !Array.isArray(draft.studentIds) || !draft.studentIds.length) {
    return toast('가격 항목과 교재 이름, 연결 학생을 다시 확인해 주세요');
  }
  const currentStudentIds = new Set(orderStudentCandidates().map(student => String(student.id)));
  if (draft.studentIds.some(id => !currentStudentIds.has(String(id)))) {
    return toast('현재 원생 명단에서 연결 학생을 다시 확인해 주세요');
  }
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  if (!draft.taskId) draft.taskId = 'ord_' + uid();
  const taskId = draft.taskId;
  if (!confirmed) {
    openBookOrderFinalConfirmation('bound', [{ title: draft.title, unitPrice: option.price, studentIds: draft.studentIds.slice() }]);
    return false;
  }
  boundBookSubmitting = true;
  if (button) button.disabled = true;
  document.querySelectorAll('[data-bound-book-option], [data-act="boundbookstudentopen"]')
    .forEach(control => { control.disabled = true; });
  try {
    const result = await sync.post('/book-order', {
      app: SYNC_APP,
      auth,
      action: 'create_bound',
      taskId: taskId,
      title: draft.title,
      productCode: draft.productCode,
      studentIds: draft.studentIds
    });
    if (!result.task || result.task.id !== taskId || result.task.orderDelivery !== 'bound_print_v1' ||
        Number(result.task.orderIdentityVersion) !== 1) {
      throw new Error('서버의 제본교재 주문 등록 결과를 확인하지 못했습니다');
    }
    boundBookDraft = null;
    boundBookOptionCode = '';
    boundBookSubmitting = false;
    bookIssueLoaded = false;
    bookIssueError = '';
    closeModal();
    render();
    await loadBookIssues(true);
    toast('제본교재 주문 완료 · 3단계 선생님 수령에서 확인해 주세요');
    return true;
  } catch (error) {
    boundBookSubmitting = false;
    if (button && button.isConnected) button.disabled = false;
    render();
    toast('제본교재 주문 실패 — ' + String(error && error.message || error));
    return false;
  }
}

async function confirmPendingBookOrder(button) {
  if (bookOrderConfirmationSubmitting || !pendingBookOrderConfirmation) return;
  const pending = pendingBookOrderConfirmation;
  if (Date.now() < Number(pending.confirmReadyAt || 0)) return;
  bookOrderConfirmationSubmitting = true;
  setBookOrderConfirmationSubmittingUi(true);
  let success = false;
  try {
    if (pending.kind === 'standard') success = await submitBookOrder(pending.items, button, true);
    else if (pending.kind === 'external') success = await submitExternalBookOrder(button, true);
    else if (pending.kind === 'bound') success = await submitBoundBookOrder(button, true);
    else if (pending.kind === 'internal') success = await submitInternalBookOrder(button, true);
    else toast('주문 확인 정보를 다시 열어 주세요');
  } finally {
    bookOrderConfirmationSubmitting = false;
    if (success) pendingBookOrderConfirmation = null;
    else setBookOrderConfirmationSubmittingUi(false);
  }
}

function bookOrderHistorySearchKey(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('ko');
}

function bookOrderHistoryRows(teacherId, titleQuery) {
  const selected = String(teacherId || '');
  const titleKey = bookOrderHistorySearchKey(titleQuery);
  return bookOrderRows.filter(row => row.academyRegisteredAt && row.studentHandedAt && !row.academyCorrectionNeeded && row.stage !== 'cancelled' &&
    (!selected || (row.owner ? String(row.owner) : '__director__') === selected) &&
    (!titleKey || bookOrderHistorySearchKey(row.title).includes(titleKey))).slice()
    .sort((a, b) => Number(b.studentHandedAt || 0) - Number(a.studentHandedAt || 0) ||
      Number(b.academyRegisteredAt || 0) - Number(a.academyRegisteredAt || 0));
}

function bookOrderHistoryTeachers() {
  const byId = new Map();
  bookOrderRows.filter(row => row.academyRegisteredAt).forEach(row => {
    const id = row.owner ? String(row.owner) : '__director__';
    if (!byId.has(id)) byId.set(id, { id, name: String(row.teacherName ||
      (row.owner ? '담당 미지정' : '관리자')) });
  });
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name, 'ko') || a.id.localeCompare(b.id));
}

function bookOrderCatalogReviewCandidate(row, reviewByBookId) {
  if (!completedBookCatalogLoaded || completedBookCatalogError || !row ||
      !['scheduled_batch_v1', 'manual_online_v1'].includes(String(row.orderDelivery || ''))) return null;
  const bookId = String(row.bookId || '');
  if (!bookId) return null;
  const candidates = reviewByBookId instanceof Map ? reviewByBookId : new Map(
    (Array.isArray(completedBookCatalogReviewCandidates) ? completedBookCatalogReviewCandidates : [])
      .filter(candidate => candidate && candidate.bookId && candidate.verificationStatus !== 'verified')
      .map(candidate => [String(candidate.bookId), candidate]));
  return candidates.get(bookId) || null;
}

function normalizeBookCatalogReviewText(value, maxLength) {
  const text = String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  return text && text.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(text) ? text : '';
}

function syncBookCatalogReviewApproveButton() {
  const titleInput = document.querySelector('[data-book-catalog-review-title]');
  const publisherInput = document.querySelector('[data-book-catalog-review-publisher]');
  const confirmInput = document.querySelector('[data-book-catalog-review-confirm]');
  const approveButton = document.querySelector('[data-act="bookcatalogreviewapprove"]');
  const title = titleInput ? normalizeBookCatalogReviewText(titleInput.value, 160) : '';
  const publisherName = publisherInput ? normalizeBookCatalogReviewText(publisherInput.value, 100) : '';
  [titleInput, publisherInput, confirmInput].filter(Boolean).forEach(control => {
    control.disabled = bookCatalogReviewSubmitting;
  });
  if (approveButton) approveButton.disabled = bookCatalogReviewSubmitting || !bookCatalogReviewTarget ||
    !title || !publisherName || !confirmInput || !confirmInput.checked;
}

function openBookCatalogReviewModal(bookId) {
  if (!session.isAdmin) return;
  if (bookCatalogReviewSubmitting) return toast('외부교재DB 승인을 처리 중입니다');
  const candidate = (Array.isArray(completedBookCatalogReviewCandidates)
    ? completedBookCatalogReviewCandidates : []).find(row => row && String(row.bookId || '') === String(bookId || '') &&
      row.verificationStatus !== 'verified');
  if (!candidate) {
    loadCompletedBookCatalog(true);
    return toast('최신 외부교재DB 확인 대상을 다시 불러옵니다');
  }
  if (candidate.verificationStatus === 'pending') {
    loadCompletedBookCatalog(true);
    return toast('자동 교재 확인이 진행 중입니다 · 잠시 후 다시 확인해 주세요');
  }
  const revision = Number(candidate.revision);
  if (!Number.isInteger(revision) || revision < 0) {
    loadCompletedBookCatalog(true);
    return toast('최신 외부교재DB 수정 번호를 다시 불러옵니다');
  }
  bookCatalogReviewTarget = {
    bookId: String(candidate.bookId), revision: revision,
    verificationStatus: String(candidate.verificationStatus || ''),
    title: String(candidate.title || ''),
    publisherName: String(candidate.publisherName || candidate.selectedPublisherName || '')
  };
  modal('외부교재DB 확인',
    '<div class="hint mb14"><b>정확한 정보 확인이 필요합니다.</b><br>실물 교재 표지나 공식 출판사 정보와 대조한 교재명·출판사만 입력해 주세요. 승인하면 외부교재 재주문 목록에 표시됩니다.</div>' +
    '<div class="field"><label class="fl" for="bookCatalogReviewTitle">정확한 교재명</label>' +
      '<input class="in" id="bookCatalogReviewTitle" data-book-catalog-review-title maxlength="160" autocomplete="off" value="' +
        esc(bookCatalogReviewTarget.title) + '" placeholder="교재명 전체를 정확히 입력"></div>' +
    '<div class="field"><label class="fl" for="bookCatalogReviewPublisher">정확한 출판사</label>' +
      '<input class="in" id="bookCatalogReviewPublisher" data-book-catalog-review-publisher maxlength="100" autocomplete="off" value="' +
        esc(bookCatalogReviewTarget.publisherName) + '" placeholder="출판사명을 정확히 입력"></div>' +
    '<label class="book-order-picker-option mt14"><input type="checkbox" data-book-catalog-review-confirm>' +
      '<span>교재명과 출판사를 직접 대조해 정확함을 확인했습니다.</span></label>',
    '<button class="btn btn-primary btn-block mt14" data-act="bookcatalogreviewapprove" disabled>정확한 정보로 외부교재DB 승인</button>');
  requestAnimationFrame(() => document.querySelector('[data-book-catalog-review-title]')?.focus());
}

async function approveBookCatalogReview(button) {
  if (!session.isAdmin || bookCatalogReviewSubmitting || !bookCatalogReviewTarget) return;
  const titleInput = document.querySelector('[data-book-catalog-review-title]');
  const publisherInput = document.querySelector('[data-book-catalog-review-publisher]');
  const confirmInput = document.querySelector('[data-book-catalog-review-confirm]');
  const rawTitle = String(titleInput && titleInput.value || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const rawPublisherName = String(publisherInput && publisherInput.value || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const title = normalizeBookCatalogReviewText(rawTitle, 160);
  const publisherName = normalizeBookCatalogReviewText(rawPublisherName, 100);
  if (!rawTitle || !rawPublisherName) return toast('정확한 교재명과 출판사를 모두 입력해 주세요');
  if (!title || title.length > 160 || rawTitle.length > 160) return toast('교재명은 160자 이하의 일반 문자로 입력해 주세요');
  if (!publisherName || publisherName.length > 100 || rawPublisherName.length > 100) return toast('출판사는 100자 이하의 일반 문자로 입력해 주세요');
  if (!confirmInput || !confirmInput.checked) return toast('정확한 정보임을 확인해 주세요');
  const target = Object.assign({}, bookCatalogReviewTarget);
  if (target.verificationStatus === 'pending') return toast('자동 교재 확인이 끝난 뒤 다시 시도해 주세요');
  if (!Number.isInteger(target.revision) || target.revision < 0) return toast('최신 외부교재DB 수정 번호를 다시 불러와 주세요');
  const auth = sync.auth();
  if (!auth) return toast('로그인이 필요합니다');
  if (!confirm('입력한 교재명과 출판사를 정확한 정본으로 승인할까요? 승인 후 외부교재 주문 목록에 표시됩니다.')) return;
  bookCatalogReviewSubmitting = true;
  syncBookCatalogReviewApproveButton();
  if (button) button.disabled = true;
  try {
    const result = await sync.post('/book-catalog', {
      app: SYNC_APP, auth: auth, action: 'review_approve',
      bookId: target.bookId, expectedRevision: target.revision,
      title: title, publisherName: publisherName
    });
    if (!result.book || String(result.book.bookId || '') !== target.bookId ||
        String(result.book.verificationStatus || '') !== 'verified' ||
        String(result.book.reviewMethod || '') !== 'admin' ||
        Number(result.book.revision) !== target.revision + 1) {
      throw new Error('서버의 외부교재DB 승인 결과를 확인하지 못했습니다');
    }
    bookCatalogReviewTarget = null;
    closeModal();
    await loadCompletedBookCatalog(true);
    await loadBookIssues(true);
    render();
    toast(completedBookCatalogError || bookIssueError
      ? '외부교재DB 승인은 완료됐습니다 · 화면 새로고침 상태를 다시 확인해 주세요'
      : '외부교재DB 확인을 승인하고 주문 기록을 갱신했습니다');
  } catch (error) {
    if (Number(error && error.status) === 409 || Number(error && error.status) === 404) {
      const pending = String(error && error.code || '') === 'BOOK_CATALOG_PENDING';
      bookCatalogReviewTarget = null;
      closeModal();
      await loadCompletedBookCatalog(true);
      await loadBookIssues(true);
      render();
      toast(pending ? '자동 교재 확인이 아직 진행 중입니다 · 잠시 후 다시 확인해 주세요'
        : '다른 화면에서 외부교재DB 정보가 먼저 변경됐습니다 · 최신 내용을 다시 확인해 주세요');
    } else {
      toast('외부교재DB 승인 실패 — ' + String(error && error.message || error));
    }
  } finally {
    bookCatalogReviewSubmitting = false;
    syncBookCatalogReviewApproveButton();
  }
}

function viewBookOrderHistory() {
  const teachers = bookOrderHistoryTeachers();
  const reviewByBookId = new Map((Array.isArray(completedBookCatalogReviewCandidates)
    ? completedBookCatalogReviewCandidates : []).filter(row => row && row.bookId && row.verificationStatus !== 'verified')
    .map(row => [String(row.bookId), row]));
  const rows = bookOrderHistorySearched
    ? bookOrderHistoryRows(bookOrderHistoryQueriedTeacherId, bookOrderHistoryQueriedTitleQuery)
    : null;
  const listHtml = rows === null
    ? '<div class="hint mt8">주문자 또는 교재명을 선택적으로 입력하고 조회를 눌러 주세요. 조건 없이 조회하면 전체 기록을 봅니다.</div>'
    : rows.length ? '<div class="book-order-history-list">' + rows.map(row => {
      const students = Array.isArray(row.students) ? row.students : [];
      const unitPrice = Number(row.unitPrice);
      const quantity = Math.max(0, Number(row.quantity || 0));
      const money = Number.isInteger(unitPrice) && unitPrice > 0
        ? (unitPrice * quantity).toLocaleString('ko-KR') + '원 (권당 ' + unitPrice.toLocaleString('ko-KR') + '원)'
        : '금액 미입력';
      const reviewCandidate = bookOrderCatalogReviewCandidate(row, reviewByBookId);
      const catalogSearchPending = reviewCandidate && reviewCandidate.verificationStatus === 'pending';
      return '<article class="book-order-history-row"><div class="card-title">' + esc(row.title || '교재명 미입력') +
        (reviewCandidate ? ' <span class="pill warn">' +
          (catalogSearchPending ? '외부교재DB 검색 중' : '외부교재DB 확인 필요') + '</span>' : '') + '</div>' +
        '<div class="book-order-history-meta"><div class="book-order-history-field"><b>배부날짜</b><span>' +
          bookOrderDateText(row.studentHandedAt) + '</span></div>' +
        '<div class="book-order-history-field"><b>주문자(선생님)</b><span>' +
          esc(row.teacherName || (row.owner ? '담당 미지정' : '관리자')) + '</span></div>' +
        '<div class="book-order-history-field"><b>학생</b><span>' + esc(students.length
          ? students.map(student => staffStudentCompactLabel(student, '이름 미입력')).join(', ') : '학생 연결 없음') + '</span></div>' +
        '<div class="book-order-history-field"><b>금액</b><span>' + esc(money) + '</span></div></div>' +
        (reviewCandidate && !catalogSearchPending && session.isAdmin ? '<div class="ops-actions"><button class="btn btn-sm btn-primary" ' +
          'data-act="bookcatalogreviewopen" data-book-id="' + esc(reviewCandidate.bookId) +
          '" aria-haspopup="dialog">외부교재DB 확인</button></div>' : '') + '</article>';
    }).join('') + '</div>'
      : '<div class="empty">조회 조건에 맞는 아카등록 완료 교재가 없습니다.</div>';
  return '<details class="card book-order-history" data-persist-key="book-order-history"><summary><span>교재 주문 기록 조회</span>' +
    '<span class="book-order-kind-state" aria-hidden="true"><span class="when-closed">펼치기</span><span class="when-open">접기</span></span></summary>' +
    '<div class="book-order-history-body"><div class="between mb14"><div class="card-sub">아카등록 완료된 교재를 배부일 최신순으로 조회합니다.</div>' +
      '<button class="btn btn-sm btn-ghost" data-act="bookcatalogrefresh"' +
        (completedBookCatalogLoading ? ' disabled' : '') + '>외부교재DB 상태 새로고침</button></div>' +
      (completedBookCatalogLoading ? '<div class="hint mb14" role="status">외부교재DB 확인 상태를 불러오는 중입니다.</div>' : '') +
      (completedBookCatalogError ? '<div class="hint mb14" style="color:var(--coral)">외부교재DB 확인 상태를 불러오지 못했습니다.</div>' : '') +
    '<div class="book-order-history-toolbar"><label class="field"><span class="fl">주문자(선생님)</span>' +
      '<select class="in" data-book-order-history-teacher><option value="">전체 주문자</option>' + teachers.map(teacher =>
        '<option value="' + esc(teacher.id) + '"' + (teacher.id === bookOrderHistoryTeacherId ? ' selected' : '') + '>' +
          esc(teacher.name) + '</option>').join('') + '</select></label>' +
      '<label class="field"><span class="fl">교재명</span><input class="in" type="search" maxlength="160" ' +
        'data-book-order-history-title placeholder="교재명 검색" value="' + esc(bookOrderHistoryTitleQuery) + '"></label>' +
      '<button class="btn btn-primary" data-act="bookorderhistorysearch">조회</button></div>' +
      listHtml + '</div></details>';
}

function viewBookOrderStart() {
  const kinds = [
    ['external', '외부교재', typeof externalBookOrderOptionsHtml === 'function' ? externalBookOrderOptionsHtml() : ''],
    ['internal', '내부교재', typeof internalBookOrderOptionsHtml === 'function' ? internalBookOrderOptionsHtml() : ''],
    ['bound', '제본교재', typeof boundBookOrderOptionsHtml === 'function' ? boundBookOrderOptionsHtml() : '']
  ];
  return '<section class="card book-order-start"><div class="card-title">교재 주문하기</div>' +
    '<div class="card-sub">교재 종류를 누르면 주문할 교재 목록이 펼쳐집니다.</div>' +
    '<div class="book-order-kinds">' + kinds.map(kind =>
      '<details class="book-order-kind" data-persist-key="book-order-' + kind[0] + '">' +
        '<summary><span>' + kind[1] + '</span><span class="book-order-kind-state" aria-hidden="true">' +
          '<span class="when-closed">펼치기</span><span class="when-open">접기</span></span></summary>' +
        '<div class="book-order-kind-body">' + kind[2] + '</div></details>').join('') +
    '</div></section>';
}

function viewBooks() {
  if (route === 'catalog') return viewLegacyBookCatalog();
  if (route === 'issues') return viewLegacyBookIssues();
  const rosterStatus = rosterErr ? '<section class="card alert"><h2 class="card-title">주문할 학생을 불러오지 못했습니다</h2>' +
    '<p class="card-sub">' + esc(rosterErr) + '</p><button class="btn btn-sm btn-ghost mt8" data-act="rosterretry">학생 명단 다시 불러오기</button></section>' : '';
  return rosterStatus + viewBookIssues() + viewBookOrderStart() + viewBookOrderHistory();
}

document.addEventListener('click', async event => {
  if (!session.ready) return;
  const el = event.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const id = el.dataset.id;
  switch (el.dataset.act) {
    case 'rosterretry': loadRoster(true); break;
    case 'bookretry': bookDb = null; bookDbErr = ''; loadBooks(); render(); break;
    case 'bookcatalogrefresh':
      completedBookCatalogError = '';
      loadCompletedBookCatalog(true);
      break;
    case 'bookcatalogreviewopen': openBookCatalogReviewModal(String(el.dataset.bookId || '')); break;
    case 'bookcatalogreviewapprove': approveBookCatalogReview(el); break;
    case 'bookorderretryrejected': await retryRejectedBookOrdersFromUi(el); break;
    case 'bookissuerefresh': rosterErr = ''; bookIssueError = ''; bookIssueLoaded = false; loadRoster(true); loadBookIssues(true); break;
    case 'bookissuefilter': {
      if (!BOOK_ISSUE_FILTERS.some(filter => filter[0] === el.dataset.status)) break;
      bookIssueFilter = el.dataset.status;
      render();
      break;
    }
    case 'bookissuetransition': transitionBookIssue(el); break;
    case 'bookorderlinkopen': openBookOrderStudentLink(el); break;
    case 'bookorderlinksave': saveBookOrderStudentLink(el); break;
    case 'bookorderpricesave': saveLegacyBookOrderPrice(el); break;
    case 'bookordertransition': transitionBookOrder(el); break;
    case 'bookordermanualresult': transitionManualOnlineOrder(el); break;
    case 'bookordercancel': cancelWaitingBookOrderItem(el); break;
    case 'bookorderreorderopen': openCancelledBookReorder(el); break;
    case 'bookorderreorderprepare': prepareCancelledBookReorder(el); break;
    case 'bookorderreceivedcancelopen': openReceivedBookOrderCancellation(el); break;
    case 'bookorderreceivedcancelsave': saveReceivedBookOrderCancellation(el); break;
    case 'externalbookorder': submitExternalBookOrder(el); break;
    case 'internalbookstudentopen': openInternalBookStudentModal(); break;
    case 'internalbookstudentlinksave': saveInternalBookStudentLink(); break;
    case 'internalbookordersubmit': submitInternalBookOrder(el); break;
    case 'boundbookstudentopen': openBoundBookStudentModal(); break;
    case 'boundbookstudentlinksave': saveBoundBookStudentLink(); break;
    case 'boundbookordersubmit': submitBoundBookOrder(el); break;
    case 'bookorderconfirm': confirmPendingBookOrder(el); break;
    case 'bookorderconfirmcancel': cancelBookOrderFinalConfirmation(); break;
    case 'ordermsg': openBookOrderMessage(id); break;
    case 'copyordermsg': {
      const field = $('#order-message');
      if (!field) break;
      try {
        await navigator.clipboard.writeText(field.value);
        toast('주문 목록을 복사했습니다');
      } catch (_) {
        field.focus();
        field.select();
        toast('선택한 주문 목록을 직접 복사해 주세요');
      }
      break;
    }
    case 'bookorderhistorysearch': {
      const select = document.querySelector('[data-book-order-history-teacher]');
      const titleInput = document.querySelector('[data-book-order-history-title]');
      const teacherId = String(select && select.value || bookOrderHistoryTeacherId || '');
      const titleQuery = String(titleInput && titleInput.value || bookOrderHistoryTitleQuery || '').slice(0, 160);
      bookOrderHistoryTeacherId = teacherId;
      bookOrderHistoryTitleQuery = titleQuery;
      bookOrderHistoryQueriedTeacherId = teacherId;
      bookOrderHistoryQueriedTitleQuery = titleQuery;
      bookOrderHistorySearched = true;
      render();
      break;
    }
    case 'bkopen': bookOpen.has(id) ? bookOpen.delete(id) : bookOpen.add(id); render(); break;
    case 'vendortoggle': {
      if (normalizeBookSearch(bookSearchQuery)) break;
      const key = el.dataset.key;
      vendorClosed.has(key) ? vendorClosed.delete(key) : vendorClosed.add(key);
      rememberBookToggleFocus(el);
      render();
      break;
    }
    case 'seriestoggle': {
      if (normalizeBookSearch(bookSearchQuery)) break;
      seriesExpansion.set(el.dataset.key, el.getAttribute('aria-expanded') !== 'true');
      rememberBookToggleFocus(el);
      render();
      break;
    }
    case 'booksearch': {
      const input = document.querySelector('[data-book-search-input]');
      applyBookSearch(input ? input.value : bookSearchQuery);
      break;
    }
    case 'booksearchclear': {
      const input = document.querySelector('[data-book-search-input]');
      if (input) { input.value = ''; input.focus(); }
      applyBookSearch('');
      break;
    }
    case 'bookoverlayretry': {
      approvedBookAdditionsLoaded = false; approvedBookEditsLoaded = false;
      approvedBookAdditionsError = ''; approvedBookEditsError = '';
      loadApprovedBookAdditions(true); loadApprovedBookEdits(true);
      break;
    }
    case 'baopen': bookAddModal(); break;
    case 'basubmit': submitBookAdd(el); break;
    case 'baownrefresh': ownBookAddQueueLoaded = false; loadOwnBookAddQueue(true); break;
    case 'beopen': editBookModal(id); break;
    case 'besubmit': submitBookEdit(el); break;
    case 'beownrefresh': ownBookEditQueueLoaded = false; loadOwnBookEditQueue(true); break;
    case 'bkorder': {
      if (!bookDb) break;
      const b = (bookDb.books || []).find(x => x.id === id);
      if (!b) break;
      singleOrderModal(b);
      break;
    }
    case 'bkordersubmit': {
      if (!batchDraft || batchDraft.length !== 1) break;
      const row = batchDraft[0];
      const unitPrice = selectedOrderUnitPrice(row.id);
      if (!unitPrice) return toast('교재 1권 금액을 1원 이상 정확히 입력해 주세요');
      const studentIds = selectedOrderStudentIds(row.id);
      if (!studentIds.length) return toast('이 교재를 사용할 학생을 한 명 이상 선택해 주세요');
      row.unitPrice = unitPrice;
      row.studentIds = studentIds.slice();
      submitBookOrder([{ bookId: row.id, title: row.title, studentIds: studentIds, unitPrice: unitPrice }], el);
      break;
    }
    case 'bkselect': {
      batchSelection.has(id) ? batchSelection.delete(id) : batchSelection.add(id);
      render();
      break;
    }
    case 'bkbatch': batchOrderModal(el.dataset.key); break;
    case 'bkbatchsubmit': {
      if (!batchDraft || !batchDraft.length) break;
      const items = batchDraft.map(row => ({
        bookId: row.id,
        title: row.title,
        studentIds: selectedOrderStudentIds(row.id),
        unitPrice: selectedOrderUnitPrice(row.id)
      }));
      if (items.some(item => !item.unitPrice)) return toast('각 교재의 1권 금액을 모두 정확히 입력해 주세요');
      if (items.some(item => !item.studentIds.length)) return toast('각 교재마다 사용할 학생을 한 명 이상 선택해 주세요');
      items.forEach((item, index) => {
        batchDraft[index].studentIds = item.studentIds.slice();
        batchDraft[index].unitPrice = item.unitPrice;
      });
      submitBookOrder(items, el);
      break;
    }
    case 'bkcancelopen': cancelOrderModal(id); break;
    case 'bkcancel': {
      const row = bookOrderRows.find(item => item.taskId === id && canCancelOrder(item));
      if (row && confirm('같은 주문의 교재를 모두 취소할까요?')) {
        await cancelSealedBookOrder(row, el);
      }
      break;
    }
  }
});

document.addEventListener('input', ev => {
  if (ev.target.closest('[data-book-catalog-review-title], [data-book-catalog-review-publisher]')) {
    syncBookCatalogReviewApproveButton();
    return;
  }
  const externalTitle = ev.target.closest('[data-external-title]');
  if (externalTitle) {
    const nextTitle = String(externalTitle.value || '').slice(0, 160);
    if (externalBookDraft.title !== nextTitle) {
      externalBookDraft.title = nextTitle;
      externalBookDraft.taskId = '';
      batchOrderTaskId = '';
    }
    syncExternalBookOrderUi();
    return;
  }
  const externalPrice = ev.target.closest('[data-external-unit-price]');
  if (externalPrice) {
    const nextPrice = String(externalPrice.value || '');
    if (externalBookDraft.unitPrice !== nextPrice) {
      externalBookDraft.unitPrice = nextPrice;
      externalBookDraft.taskId = '';
      batchOrderTaskId = '';
    }
    syncExternalBookOrderUi();
    return;
  }
  const historyTitle = ev.target.closest('[data-book-order-history-title]');
  if (historyTitle) {
    bookOrderHistoryTitleQuery = String(historyTitle.value || '').slice(0, 160);
    return;
  }
  const boundBookTitle = ev.target.closest('[data-bound-book-title]');
  if (boundBookTitle) {
    syncBoundBookStudentLinkButton();
    return;
  }
  const bookIssueSearch = ev.target.closest('[data-book-issue-search]');
  if (bookIssueSearch) {
    applyBookIssueSearch(bookIssueSearch.value);
    return;
  }
  const bookSearch = ev.target.closest('[data-book-search-input]');
  if (bookSearch) {
    applyBookSearch(bookSearch.value);
    return;
  }
});

document.addEventListener('change', ev => {
  if (ev.target.closest('[data-book-catalog-review-confirm]')) {
    syncBookCatalogReviewApproveButton();
    return;
  }
  const externalPublisher = ev.target.closest('[data-external-publisher]');
  if (externalPublisher) {
    const value = String(externalPublisher.value || '');
    const publisher = externalPublisherChoice(value);
    externalBookDraft = emptyExternalBookDraft();
    if (publisher) {
      externalBookDraft.publisherValue = publisher.value;
      externalBookDraft.publisherName = publisher.publisherName;
      externalBookDraft.vendorName = publisher.vendorName;
    }
    batchVendorName = '';
    batchOrderTaskId = '';
    render();
    requestAnimationFrame(() => document.querySelector('[data-external-publisher]')?.focus());
    return;
  }
  const externalBook = ev.target.closest('[data-external-book]');
  if (externalBook) {
    const value = String(externalBook.value || '');
    const book = value && value !== EXTERNAL_BOOK_DIRECT
      ? externalCatalogBooks(externalBookDraft.publisherName).find(row => row.bookId === value)
      : null;
    externalBookDraft.bookValue = value;
    externalBookDraft.bookId = book ? book.bookId : '';
    externalBookDraft.title = book ? book.title : '';
    externalBookDraft.taskId = '';
    batchOrderTaskId = '';
    render();
    requestAnimationFrame(() => document.querySelector(value === EXTERNAL_BOOK_DIRECT
      ? '[data-external-title]'
      : '[data-external-book]')?.focus());
    return;
  }
  const externalStudent = ev.target.closest('[data-external-student]');
  if (externalStudent) {
    externalBookDraft.studentIds = Array.from(document.querySelectorAll('[data-external-student]:checked'))
      .map(input => String(input.value || '')).filter(Boolean);
    externalBookDraft.taskId = '';
    batchOrderTaskId = '';
    syncExternalBookOrderUi();
    return;
  }
  const internalBookOptionInput = ev.target.closest('[data-internal-book-option]');
  if (internalBookOptionInput) {
    const nextCode = String(internalBookOptionInput.value || '');
    const option = internalBookOption(nextCode);
    if (!option || internalBookSubmitting) return;
    if (internalBookOptionCode !== nextCode) {
      internalBookOptionCode = nextCode;
      internalBookVolume = '';
      internalBookDraft = null;
    }
    syncInternalBookOrderUi();
    return;
  }
  const internalBookVolumeInput = ev.target.closest('[data-internal-book-volume]');
  if (internalBookVolumeInput) {
    const nextCode = String(internalBookVolumeInput.dataset.productCode || '');
    const option = internalBookOption(nextCode);
    const nextVolume = String(internalBookVolumeInput.value || '');
    if (!internalBookHasVolume(option) || internalBookSubmitting) return;
    if (internalBookOptionCode !== nextCode || internalBookVolume !== nextVolume) internalBookDraft = null;
    internalBookOptionCode = nextCode;
    internalBookVolume = nextVolume;
    syncInternalBookOrderUi();
    return;
  }
  const internalBookStudent = ev.target.closest('[data-internal-book-student]');
  if (internalBookStudent) {
    syncInternalBookStudentLinkButton();
    return;
  }
  const boundBookOptionInput = ev.target.closest('[data-bound-book-option]');
  if (boundBookOptionInput) {
    const nextCode = String(boundBookOptionInput.value || '');
    if (!boundBookOption(nextCode)) return;
    if (boundBookOptionCode !== nextCode) boundBookDraft = null;
    boundBookOptionCode = nextCode;
    render();
    requestAnimationFrame(() => document.querySelector('[data-bound-book-option][value="' + CSS.escape(nextCode) + '"]')?.focus());
    return;
  }
  const boundBookStudent = ev.target.closest('[data-bound-book-student]');
  if (boundBookStudent) {
    syncBoundBookStudentLinkButton();
    return;
  }
  const historyTeacher = ev.target.closest('[data-book-order-history-teacher]');
  if (historyTeacher) {
    bookOrderHistoryTeacherId = String(historyTeacher.value || '');
    return;
  }
});
