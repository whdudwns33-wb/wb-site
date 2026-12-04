import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLocalKv } from './local-kv.mjs';

const dir = await mkdtemp(path.join(os.tmpdir(), 'local-kv-'));
let t = 1_000_000;
const kv = createLocalKv(path.join(dir, 'kv.sqlite'), () => t);
try {
  assert.equal(await kv.get('없음'), null);
  await kv.put('haru:state:A1', JSON.stringify({ n: 1 }));
  assert.deepEqual(await kv.get('haru:state:A1', 'json'), { n: 1 });
  assert.equal(await kv.get('haru:state:A1'), '{"n":1}');
  await kv.put('haru:state:A1', JSON.stringify({ n: 2 }));
  assert.deepEqual(await kv.get('haru:state:A1', 'json'), { n: 2 });
  await kv.put('haru%x', '1'); await kv.put('harux', '1'); await kv.put('student:A1', '{}');
  assert.deepEqual((await kv.list({ prefix: 'haru%' })).keys.map(k => k.name), ['haru%x']);
  assert.deepEqual((await kv.list({ prefix: 'haru:' })).keys.map(k => k.name), ['haru:state:A1']);
  assert.equal((await kv.list({})).list_complete, true);
  await kv.put('x:🙂:1', '1'); await kv.put('x:🙂:2', '1'); await kv.put('x:한:1', '1');
  assert.deepEqual((await kv.list({ prefix: 'x:🙂:' })).keys.map(k => k.name), ['x:🙂:1', 'x:🙂:2']);
  assert.deepEqual((await kv.list({ prefix: 'x:한:' })).keys.map(k => k.name), ['x:한:1']);
  // TTL: 만료 뒤에는 읽히지도 목록에 뜨지도 않는다
  await kv.put('pend:n1', '{}', { expirationTtl: 60 });
  assert.notEqual(await kv.get('pend:n1'), null);
  t += 61_000;
  assert.equal(await kv.get('pend:n1'), null);
  assert.deepEqual((await kv.list({ prefix: 'pend:' })).keys, []);
  await kv.delete('student:A1');
  assert.equal(await kv.get('student:A1'), null);
  console.log('local-kv: ok');
} finally { kv.close(); await rm(dir, { recursive: true, force: true }); }
