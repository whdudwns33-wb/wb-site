'use strict';
/* sweep 의 시험 — 망 없이, 가짜 시계와 가짜 받기로만 돌린다. */
import assert from 'node:assert';
import { sweep } from './sweep.mjs';

let fail = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.error(`  X ${name}\n    ${e.message}`); }
};
const ta = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.error(`  X ${name}\n    ${e.message}`); }
};

/* 가짜 시계: tick 을 부를 때만 시간이 흐른다 — 실제로 기다리지 않는다 */
function clock() {
  let ms = 0;
  return { now: () => ms, advance: (n) => { ms += n; } };
}

console.log('sweep');

await ta('모든 행을 받고 결과를 행에 적는다', async () => {
  const rows = [{ url: 'a' }, { url: 'b' }, { url: 'c' }];
  const r = await sweep(rows, async (row) => ({ code: '200', via: 'curl:' + row.url }));
  assert.equal(r.tried, 3);
  assert.equal(r.unreached, 0);
  assert.deepEqual(rows.map(x => x.code), ['200', '200', '200']);
  assert.equal(rows[2].via, 'curl:c');
});

await ta('pool=1 이면 한 번에 하나씩만 받는다 (순차가 필요한 자리를 지킨다)', async () => {
  let live = 0, peak = 0;
  const rows = Array.from({ length: 6 }, (_, i) => ({ url: 'u' + i }));
  await sweep(rows, async () => {
    live++; peak = Math.max(peak, live);
    await new Promise(z => setTimeout(z, 1));
    live--;
    return { code: '200' };
  }, { pool: 1 });
  assert.equal(peak, 1, `동시에 ${peak}개가 돌았다`);
});

await ta('pool 을 올리면 그 수까지만 동시에 받는다', async () => {
  let live = 0, peak = 0;
  const rows = Array.from({ length: 12 }, (_, i) => ({ url: 'u' + i }));
  await sweep(rows, async () => {
    live++; peak = Math.max(peak, live);
    await new Promise(z => setTimeout(z, 1));
    live--;
    return { code: '200' };
  }, { pool: 3 });
  assert.equal(peak, 3, `동시에 ${peak}개가 돌았다`);
});

await ta('행보다 pool 이 커도 일꾼을 행 수만큼만 만든다', async () => {
  const rows = [{ url: 'a' }];
  const r = await sweep(rows, async () => ({ code: '200' }), { pool: 9 });
  assert.equal(r.tried, 1);
});

await ta('빈 배열에도 멈추지 않는다', async () => {
  const r = await sweep([], async () => ({ code: '200' }), { pool: 4 });
  assert.deepEqual([r.tried, r.unreached], [0, 0]);
});

await ta('예산을 넘기면 남은 행은 받지 않고 unreached 로 표시한다', async () => {
  const c = clock();
  const rows = Array.from({ length: 10 }, (_, i) => ({ url: 'u' + i }));
  let calls = 0;
  const r = await sweep(rows, async () => { calls++; c.advance(1000); return { code: '200' }; },
    { pool: 1, budgetMs: 3000, now: c.now });
  assert.equal(calls, 3, `${calls}번 받았다 (3번이어야 한다)`);
  assert.equal(r.tried, 3);
  assert.equal(r.unreached, 7);
  assert.equal(rows.filter(x => x.unreached).length, 7);
  /* 받지 않은 행에는 코드가 적히지 않는다 — 「받아 본 것」과 구별되어야 한다 */
  assert.ok(rows.slice(3).every(x => x.code === undefined), '안 받은 행에 코드가 적혔다');
});

await ta('예산이 넉넉하면 아무것도 빠뜨리지 않는다', async () => {
  const c = clock();
  const rows = Array.from({ length: 5 }, (_, i) => ({ url: 'u' + i }));
  const r = await sweep(rows, async () => { c.advance(10); return { code: '200' }; },
    { pool: 1, budgetMs: 10_000, now: c.now });
  assert.equal(r.unreached, 0);
  assert.equal(r.tried, 5);
});

await ta('apply 를 주면 결과를 적는 방법을 부르는 쪽이 정한다', async () => {
  const rows = [{ url: 'a' }];
  await sweep(rows, async () => ({ code: '404' }), {
    apply: (row, got) => { row.code = got.code; row.verdict = got.code === '404' ? 'bad' : 'ok'; },
  });
  assert.equal(rows[0].verdict, 'bad');
});

await ta('onProgress 는 받은 것과 건너뛴 것을 함께 센다', async () => {
  const c = clock();
  const rows = Array.from({ length: 4 }, (_, i) => ({ url: 'u' + i }));
  const seen = [];
  await sweep(rows, async () => { c.advance(1000); return { code: '200' }; },
    { pool: 1, budgetMs: 2000, now: c.now, onProgress: (d, n) => seen.push(`${d}/${n}`) });
  /* 두 개만 받고 둘은 건너뛰므로 진행 보고는 받은 두 번만 올라온다 */
  assert.deepEqual(seen, ['1/4', '2/4']);
});

await ta('예산이 0 이면 하나도 받지 않는다 — 그래도 끝난다', async () => {
  const c = clock();
  const rows = Array.from({ length: 3 }, (_, i) => ({ url: 'u' + i }));
  let calls = 0;
  const r = await sweep(rows, async () => { calls++; return { code: '200' }; },
    { pool: 2, budgetMs: 0, now: c.now });
  assert.equal(calls, 0);
  assert.equal(r.unreached, 3);
});

console.log(fail ? `\nFAIL — ${fail}건` : '\nOK — sweep');
if (fail) process.exit(1);
