// 문길 전용 키와 해시만 담은 발급 SQL을 오프라인에서 만든다.
import { open, unlink } from 'node:fs/promises';
import { hashKey, makeKey } from '../shared/read-mcp.mjs';
import { MUNGIL_KEY_OWNER, MUNGIL_KEY_PREFIX } from './mungil-api.mjs';

const [sqlFile, keyFile, ...extra] = process.argv.slice(2);
if (!sqlFile || extra.length) {
  console.error('사용: node crm/mungil-key-cli.mjs <발급 SQL 파일> [키 파일]');
  process.exit(1);
}

const created = [];
async function writePrivate(path, data) {
  const file = await open(path, 'wx', 0o600);
  created.push(path);
  try { await file.writeFile(data); }
  finally { await file.close(); }
}

try {
  const key = makeKey(MUNGIL_KEY_PREFIX);
  const id = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = now + 90 * 86_400_000;
  const sql = `INSERT INTO wb_mcp_keys (id,owner,token_hash,name,scope,created_at,expires_at)
VALUES ('${id}','${MUNGIL_KEY_OWNER}','${await hashKey(key)}','문길 예약','write',${now},${expiresAt})
ON CONFLICT(id) DO NOTHING;\n`;
  await writePrivate(sqlFile, sql);
  if (keyFile) await writePrivate(keyFile, key + '\n');
  else await new Promise((resolve, reject) => process.stdout.write(key + '\n', error => error ? reject(error) : resolve()));
  console.error('문길 키 발급 파일 생성 · ID ' + id + ' · 만료 ' + new Date(expiresAt).toISOString());
} catch {
  await Promise.allSettled(created.map(path => unlink(path)));
  console.error('문길 키 발급 파일을 만들지 못했습니다');
  process.exitCode = 1;
}
