import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { writeIssueFiles } from './eumgil-key-cli.mjs';
import { hashKey } from '../shared/read-mcp.mjs';

test('이음길 발급 파일은 0600, DB는 90일 쓰기 해시만 보관하고 기존 파일을 보존한다', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'eumgil-fixture-'));
  t.after(() => rm(dir, { recursive: true }));
  const sql = join(dir, 'fixture.sql'), file = join(dir, 'fixture.txt');
  const fixture = 'synthetic-not-a-usable-key';
  const { id } = await writeIssueFiles(sql, file, fixture);
  if (process.platform !== 'win32') {
    for (const path of [sql, file]) assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  const text = await readFile(sql, 'utf8');
  assert.ok(!text.includes(fixture));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./migrations/004_mcp_keys.sql', import.meta.url), 'utf8'));
  db.exec(text);
  const row = db.prepare('SELECT * FROM wb_mcp_keys WHERE id=?').get(id);
  assert.equal(row.owner, 'eumgil');
  assert.equal(row.scope, 'write');
  assert.equal(row.token_hash, await hashKey(fixture));
  assert.equal(row.expires_at - row.created_at, 90 * 86400000);
  await assert.rejects(writeIssueFiles(sql, file, 'other'), { code: 'EEXIST' });
  await assert.rejects(writeIssueFiles(sql + '.new', file, 'other'), { code: 'EEXIST' });
  await assert.rejects(stat(sql + '.new'), { code: 'ENOENT' });
  assert.equal(await readFile(file, 'utf8'), fixture + '\n');
  assert.equal(await readFile(sql, 'utf8'), text);
});
