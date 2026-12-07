'use strict';
/* maint-detect 검사 — 망을 타지 않는다. 지면 글자만 넣어 본다. */
import assert from 'node:assert/strict';
import { maintenanceNotice, maintenanceNote } from './maint-detect.mjs';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  ok ' + name); };

/* 2026-12-07 museum.go.kr 이 404 와 함께 내준 지면을 줄여 옮긴 것 */
const MUSEUM = `<!DOCTYPE html><html><head>
<title>국립중앙박물관 누리집 서비스 일시 중단 안내</title></head><body>
<p>안녕하십니까. 국립중앙박물관입니다.<br>관내 전산실 내부 공사로 인하여 서비스가 일시 중지되오니 양해하여 주시기 바랍니다.</p>
<ul><li><span>· 작업내용</span><span>국립중앙박물관 전산실 내부 공사</span></li>
<li><span>· 작업시간</span><span>2026년 12월 06일(일) 오후 6시 ~ 2026년 12월 07일(월) 오후 3시</span></li></ul>
</body></html>`;

t('점검 안내를 알아본다', () => {
  const m = maintenanceNotice(MUSEUM);
  assert.ok(m, '점검 안내인데 null 이 나왔다');
  assert.equal(m.reason, '점검·공사 안내 지면');
});

t('작업시간을 뽑아 준다 — 언제 다시 볼지 사람이 알아야 한다', () => {
  const m = maintenanceNotice(MUSEUM);
  assert.ok(/2026년 12월 07일/.test(m.window), '작업시간을 못 뽑았다: ' + JSON.stringify(m.window));
});

t('제목에만 적혀 있어도 알아본다 — museum.go.kr 이 그랬다', () => {
  const only = '<html><head><title>누리집 서비스 일시 중단 안내</title></head><body><p>이용에 불편을 드려 죄송합니다.</p></body></html>';
  assert.ok(maintenanceNotice(only));
});

t('진짜 없는 페이지는 점검으로 읽지 않는다', () => {
  const err = '<html><head><title>오류</title></head><body><h1>페이지를 찾을 수 없습니다</h1><p>주소를 확인해 주세요.</p></body></html>';
  assert.equal(maintenanceNotice(err), null);
});

t('「점검」이 적힌 긴 기사는 점검 안내가 아니다 — 길이 상한이 막는다', () => {
  const article = '<html><head><title>정기 점검 안내 제도가 바뀐다</title></head><body>' +
    ('엘리베이터 정기 점검 제도가 올해부터 달라진다. '.repeat(200)) + '</body></html>';
  assert.ok(article.length > 4000, '시료가 짧아서 검사가 무의미하다');
  assert.equal(maintenanceNotice(article), null);
});

t('「공사」 한 낱말만으로는 걸리지 않는다', () => {
  const short = '<html><head><title>도로 공사 구간 안내</title></head><body><p>내일부터 2차선이 넓어집니다.</p></body></html>';
  assert.equal(maintenanceNotice(short), null);
});

t('영문 안내도 알아본다', () => {
  assert.ok(maintenanceNotice('<html><head><title>Service notice</title></head><body><p>This site is temporarily unavailable.</p></body></html>'));
  assert.ok(maintenanceNotice('<html><head><title>Maintenance</title></head><body><p>We are under scheduled maintenance.</p></body></html>'));
});

t('빈 입력·문자열 아님에 터지지 않는다', () => {
  for (const v of ['', null, undefined, 0, {}, []]) assert.equal(maintenanceNotice(v), null);
});

t('길이 상한을 올리면 긴 안내문도 잡힌다 — 상한이 기준임을 드러낸다', () => {
  const long = '<html><head><title>시스템 점검 안내</title></head><body>' +
    ('서비스가 일시 중단됩니다. 양해 바랍니다. '.repeat(200)) + '</body></html>';
  assert.equal(maintenanceNotice(long), null);
  assert.ok(maintenanceNotice(long, { maxLen: 100000 }));
});

t('textOf 를 주면 그 함수로 본문을 뽑는다 — srccheck 의 bodyText 를 그대로 쓰게', () => {
  let called = 0;
  const m = maintenanceNotice(MUSEUM, { textOf: (h) => { called++; return h.replace(/<[^>]+>/g, ' '); } });
  assert.equal(called, 1);
  assert.ok(m);
});

t('보고 한 줄은 「바꾸지 마세요」라고 적는다 — ✗ 는 교체 신호였다', () => {
  const note = maintenanceNote(maintenanceNotice(MUSEUM));
  assert.ok(/주소를 바꾸지 마세요/.test(note), note);
  assert.ok(/작업시간/.test(note), note);
  assert.ok(!/없는 페이지/.test(note));
  assert.ok(/점검 중인 누리집/.test(maintenanceNote(null)));
});

t('작업시간 뒤 각주(별표)는 끌고 오지 않는다', () => {
  const m = maintenanceNotice(MUSEUM);
  assert.ok(!/상기 시간/.test(m.window), '각주가 섞였다: ' + m.window);
  assert.ok(/오후 3시$/.test(m.window), m.window);
});
console.log(`maint-detect: ${n}개 통과`);
