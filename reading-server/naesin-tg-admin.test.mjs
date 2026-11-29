/* 관리 화면의 실제 클릭 처리에 자체 창작 과제와 가짜 응답을 연결한다. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('./public/naesin-tg-admin.html', import.meta.url), 'utf8');
const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
const nodes = new Map(), handlers = new Map(), requests = [];
const node = (sel) => {
  if (!nodes.has(sel)) nodes.set(sel, { value: '', focus() {} });
  return nodes.get(sel);
};
const picks = ['own-1', 'own-2', 'own-3'].map((value) => ({ value, checked: false }));
const ids = () => picks.filter((p) => p.checked).map((p) => p.value);
let rejectSave = false;
const context = vm.createContext({
  localStorage: { getItem: () => null }, WBAdminLogin: { mount() {} },
  document: {
    querySelector: node,
    querySelectorAll: (selector) => selector === '.pick' ? picks : picks.filter((p) => p.checked),
    addEventListener: (name, fn) => handlers.set(name, fn),
  },
  fetch: async (url, opt) => {
    requests.push({ url, method: opt.method, body: JSON.parse(opt.body) });
    return { status: rejectSave ? 400 : 200, ok: !rejectSave, json: async () => ({ error: '마감일을 확인해 주세요.' }) };
  },
  sheets: picks.map((p) => ({ id: p.value, title: p.value, kind: 'test', step: 1, pages: 1, count: 1 })),
  tasks: [
    { id: 't-codes', title: '합성 과제', due: '2026-12-02', target: { kind: 'codes', codes: ['own-1', 'own-2'] }, sheetIds: ['own-2', 'own-1'] },
    { id: 't-class', title: '합성 반 과제', due: '2026-12-03', target: { kind: 'cls', cls: '합성 A반' }, sheetIds: ['own-3'] },
    { id: 't-all', title: '합성 전체 과제', due: '2026-12-04', target: { kind: 'all' }, sheetIds: ['own-3'] },
  ].map((t) => ({ ...t, status: { targets: 0, submitted: 0, missing: [] } })),
});
vm.runInContext(script + '\nSHEETS = sheets; TASKS = tasks; refresh = async () => render(); render();', context);
const click = (id, dataset = {}) => handlers.get('click')({ target: { closest: () => ({ id, dataset }) } });
const edit = (id) => click('', { tedit: id });
const form = () => ['title', 'due', 'kind', 'who'].map((id) => node('#k_' + id).value);

assert.match(node('#app').innerHTML, /data-tedit="t-codes">고치기/);
await edit('t-codes');
assert.deepEqual(form(), ['합성 과제', '2026-12-02', 'codes', 'own-1, own-2']);
assert.deepEqual(ids(), ['own-1', 'own-2']);
assert.equal(node('#k_heading').textContent, '과제 고치는 중');
assert.equal(node('#k_cancel').hidden, false);
node('#k_title').value = '고친 과제';
picks[2].checked = true;
rejectSave = true;
await click('task');
assert.match(node('#app').innerHTML, /마감일을 확인해 주세요/);
assert.equal(form()[0], '고친 과제');
assert.deepEqual(ids(), ['own-1', 'own-2', 'own-3']);
rejectSave = false;
await click('task');
assert.deepEqual(requests.at(-1), {
  url: '/api/naesin-tg/admin/task', method: 'POST',
  body: { id: 't-codes', title: '고친 과제', due: '2026-12-02', sheetIds: ['own-2', 'own-1', 'own-3'], target: { kind: 'codes', codes: ['own-1', 'own-2'] } },
});
assert.match(node('#app').innerHTML, /과제를 고쳤습니다/);

await edit('t-class');
assert.deepEqual(form(), ['합성 반 과제', '2026-12-03', 'cls', '합성 A반']);
await edit('t-all');
assert.deepEqual(form(), ['합성 전체 과제', '2026-12-04', 'all', '']);
assert.deepEqual(ids(), ['own-3']);
await click('k_cancel');
assert.deepEqual(form(), ['', '', 'all', '']);
assert.deepEqual(ids(), []);
assert.equal(node('#k_cancel').hidden, true);
assert.equal(requests.length, 2);
picks[0].checked = true;
await click('task');
assert.equal(Object.hasOwn(requests.at(-1).body, 'id'), false);
console.log('✓ 탐구 관리 화면 과제 값·문제지 복원, 같은 id 저장, 오류 뒤 재시도, 취소와 새 과제');
