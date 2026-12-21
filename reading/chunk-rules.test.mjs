'use strict';
/* chunk.mjs 의 「끊으면 틀린 자리」 규칙 시험 — 망 없이 돈다.
 *
 * 이 규칙은 매주 모든 초안의 조각 경계를 정하는데 시험이 없었다.
 * 2026-12-21(W52)에 draft-validate 가 같은 규칙으로 손질 결과를 다시 재기 시작하면서
 * 거짓 양성이 드러났다 — 단위 「세」 에 조사가 붙은 꼴로 읽혀 「15개는 ∕ 세는 대상이」 가
 * 금지 자리로 잡혔다. 그 자리와 함께 규칙의 뼈대를 못박아 둔다. */
import assert from 'node:assert';
import { forbidden } from './chunk.mjs';

let fail = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.error(`  X ${name}\n    ${e.message}`); }
};
/* 「앞말 / 뒷말」 로 끊었을 때의 판정 — 뒤에 한 어절을 더 붙여 마지막 어절이 아니게 둔다 */
const cut = (a, b, tail = '끝.') => forbidden([`${a} `, `${b} `, tail], 0);

console.log('chunk 금지 경계');

t('수와 단위 사이는 막는다', () => {
  assert.ok(cut('5', '일'), '「5 / 일」 이 열려 있다');
  assert.ok(cut('15', '퍼센트'), '「15 / 퍼센트」 가 열려 있다');
  assert.ok(cut('세', '명이'), '「세 / 명이」 가 열려 있다');
  assert.ok(cut('열', '권을'), '「열 / 권을」 이 열려 있다');
  assert.ok(cut('3,000', '명을'), '「3,000 / 명을」 이 열려 있다');
});

t('W52 거짓 양성: 앞말이 수가 아니면 단위로 보지 않는다', () => {
  assert.equal(cut('15개는', '세는'), null, '「15개는 / 세는」 을 막았다');
  assert.equal(cut('허브', '세는'), null, '「허브 / 세는」 을 막았다');
  assert.equal(cut('나라를', '도는'), null, '「나라를 / 도는」 을 막았다');
  assert.equal(cut('일이', '많은'), null, '「일이 / 많은」 을 막았다');
});

t('의존명사는 앞말에 매달린다', () => {
  assert.ok(cut('할', '수'), '「할 / 수」 가 열려 있다');
  assert.ok(cut('가는', '것이'), '「가는 / 것이」 가 열려 있다');
  assert.ok(cut('그런', '점을'), '「그런 / 점을」 이 열려 있다');
});

t('관형어 뒤는 막는다 — 꾸밈 받는 말이 온다', () => {
  assert.ok(cut('이전보다 높은'.split(' ')[1], '전문성과'), '「높은 / 전문성과」 가 열려 있다');
  assert.ok(cut('필요한', '인력과'), '「필요한 / 인력과」 가 열려 있다');
  assert.ok(cut('새로운', '방법을'), '「새로운 / 방법을」 이 열려 있다');
});

t('보조용언 짝은 한 덩어리다', () => {
  assert.ok(cut('말해', '준다'), '「말해 / 준다」 가 열려 있다');
  assert.ok(cut('밟아', '본'), '「밟아 / 본」 이 열려 있다');
});

t('「한」 은 두 가지다 — 관형사는 붙고 의존명사는 끊긴다', () => {
  assert.ok(cut('한', '개를'), '관형사 「한 / 개를」 이 열려 있다');
  assert.equal(forbidden(['남아 ', '있는 ', '한 ', '괜찮다.'], 2), null, '의존명사 「한」 뒤를 막았다');
});

t('구·절 경계는 열어 둔다 — 주어부와 서술부, 목적어와 서술어', () => {
  assert.equal(cut('국립국어원은', '발표했다'), null);
  assert.equal(cut('41개를', '다듬었다'), null);
  assert.equal(cut('조사를', '거쳤다'), null);
});

t('W52 거짓 양성: 문장이 끝난 자리는 어떤 규칙도 막지 않는다', () => {
  assert.equal(cut('확인한 것이다.', '같은'), null, '문장 끝 뒤의 「같은」 을 막았다');
  assert.equal(cut('마쳤다.', '수'), null, '문장 끝 뒤의 의존명사를 막았다');
  assert.equal(cut('끝났다.', '세는'), null);
  assert.equal(cut('했다."', '같은'), null, '따옴표가 닫힌 문장 끝을 막았다');
  /* 문장 안에서는 그대로 막아야 한다 */
  assert.ok(cut('부정맥', '같은'), '문장 안의 「같은」 이 열려 있다');
});

t('원문에 띄어쓰기가 없으면 끊을 수 없다', () => {
  assert.ok(forbidden(['붙은', '말 ', '끝.'], 0), '띄어쓰기 없는 자리를 열었다');
});

t('마지막 어절 뒤는 따로 알려 준다', () => {
  assert.equal(forbidden(['하나 ', '둘 '], 1), '마지막 어절 뒤');
});

console.log(fail ? `\nFAIL — ${fail}건` : '\nOK — chunk 금지 경계');
if (fail) process.exit(1);
