import assert from 'node:assert/strict';
import test from 'node:test';
import { bookOrderMessageFitsEucKr } from './book-order-euc-kr.js';
import { buildBookOrderMessage } from './book-order-create.js';

test('교재명 한글과 주문 양식은 통과하고 KS X 1001 밖 글자는 차단한다', () => {
  const message = title => buildBookOrderMessage('동아출판사', [{ title, qty: '1권' }]);
  assert.equal(bookOrderMessageFitsEucKr(message('뜯어먹는 중학 영단어 1200 기본')), true);
  assert.equal(bookOrderMessageFitsEucKr(message('뚣어벅는 중학 영단어 1200 기본')), false);
  assert.equal(bookOrderMessageFitsEucKr(message('교재 📚')), false);
  assert.equal(bookOrderMessageFitsEucKr(message('교재\u0000')), false);
});
