import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createEumgilServer, d1Writer, salesHash } from './eumgil-server.mjs';

const sample = { ref: 'eumgil-42', group: '센터 검사', product: '웩슬러 지능', stage: '성사',
  amount: 100000, reason: '', channel: 'phone', grade: '초1' };
const keyHash = createHash('sha256').update('fixture').digest();
async function local(t, write, hash = keyHash) {
  const server = createEumgilServer(hash, write);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/ext/eumgil-result';
  return async (data, status, headers = {}) => {
    const res = await fetch(url, { method: 'POST', duplex: 'half',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json', ...headers },
      body: data?.constructor === Object ? JSON.stringify(data) : data });
    const body = await res.json();
    assert.equal(res.status, status);
    assert.deepEqual(Object.keys(body), [status === 200 ? 'result' : 'error']);
    return body.result;
  };
}

test('연결 전, 브라우저·중계, 인증, 본문 상한과 잘못된 UTF-8', async t => {
  const closed = await local(t, () => 1, salesHash('./없는-시험-파일'));
  await closed(sample, 503);
  await (await local(t, null))(sample, 503);
  const post = await local(t, () => 1);
  for (const h of ['Origin', 'Sec-Fetch-Site', 'Forwarded', 'X-Forwarded-For', 'CF-Connecting-IP'])
    await post(sample, 403, { [h]: '' });
  await post(sample, 403, { authorization: 'Bearer wrong' });
  await post(sample, 400, { 'content-type': 'text/plain' });
  await post(Buffer.from([255]), 400);
  const body = Buffer.from(JSON.stringify(sample));
  const full = Buffer.concat([body, Buffer.alloc(64000 - body.length, 32)]);
  await post(full, 200);
  await post(Buffer.concat([full, Buffer.from(' ')]), 413);
  await post((async function* () { yield full; yield Buffer.from(' '); })(), 413);
});

test('개인정보·잘못된 마감 거절, 저장 미확정은 재시도', async t => {
  let calls = 0;
  const post = await local(t, () => { calls++; throw new Error(); });
  for (const patch of [{ ref: '_bad' }, { ref: 'a'.repeat(65) }, { ref: '010-0000-0001' },
    { product: '010 0000 0001' }, { product: '' }, { studentName: '합성' }, { enrollId: 1 },
    { group: '기타' }, { stage: '대기' }, { amount: -1 }, { amount: 0.1 }, { amount: '0' },
    { reason: 'U' }, { stage: '미성사', reason: 'T' }, { stage: '미성사', amount: 0, reason: 'X' },
    { grade: '합성' }, { channel: 'bad' }]) await post({ ...sample, ...patch }, 400);
  assert.equal(calls, 0);
  await post(sample, 503);
  assert.equal(calls, 1);
});

test('가짜 D1에 최초 한 번만 기록하고 성사·미성사 모두 재전송 가능', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const migration = readFileSync(new URL('./migrations/007_eumgil_results.sql', import.meta.url), 'utf8');
  db.exec(migration); db.exec(migration);
  const config = { account: 'a'.repeat(32), database: 'b'.repeat(36), token: 'fixture' };
  const post = await local(t, d1Writer(config, async (url, init) => {
    assert.equal(init.redirect, 'error');
    const { sql, params } = JSON.parse(init.body);
    const { changes } = db.prepare(sql).run(...params);
    return Response.json({ success: true, result: [{ success: true, meta: { changes } }] });
  }));
  assert.deepEqual((await Promise.all([post(sample, 200), post(sample, 200)])).sort(), ['created', 'same']);
  assert.equal(await post({ ...sample, amount: 1 }, 200), 'same');
  const lost = { ...sample, ref: 10, stage: '미성사', amount: 0, reason: 'N', channel: undefined, grade: '' };
  assert.equal(await post(lost, 200), 'created');
  assert.equal(await post({ ...lost, ref: '10' }, 200), 'same');
  assert.equal(db.prepare('SELECT sum(amount) AS total FROM crm_eumgil_results').get().total, 100000);
  assert.equal(db.prepare("SELECT channel FROM crm_eumgil_results WHERE ref='10'").get().channel, 'unknown');
  const failed = await local(t, d1Writer(config, async () => Response.json({ success: true, result: [] })));
  await failed(sample, 503);
});
