// 원문을 화면에 출력하지 않고 전용 파일 한 곳에만 남긴다.
import { open, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { hashKey, makeKey } from '../shared/read-mcp.mjs';
import { EUMGIL_KEY_OWNER, EUMGIL_KEY_PREFIX } from './eumgil-api.mjs';

export async function writeIssueFiles(sqlFile, keyFile, key) {
  const created = [];
  async function writePrivate(path, data) {
    const file = await open(path, 'wx', 0o600);
    created.push(path);
    try { await file.writeFile(data); }
    finally { await file.close(); }
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = now + 90 * 86_400_000;
  const sql = `INSERT INTO wb_mcp_keys (id,owner,token_hash,name,scope,created_at,expires_at)
VALUES ('${id}','${EUMGIL_KEY_OWNER}','${await hashKey(key)}','이음길 결과','write',${now},${expiresAt})
ON CONFLICT(id) DO NOTHING;\n`;
  try {
    await writePrivate(sqlFile, sql);
    await writePrivate(keyFile, key + '\n');
    return { id, expiresAt };
  } catch (error) {
    await Promise.allSettled(created.map(path => unlink(path)));
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [sqlFile, keyFile, ...extra] = process.argv.slice(2);
  if (!sqlFile || !keyFile || extra.length) {
    console.error('사용: node crm/eumgil-key-cli.mjs <발급 SQL 파일> <키 파일>');
    process.exit(1);
  }
  try {
    const { id, expiresAt } = await writeIssueFiles(sqlFile, keyFile, makeKey(EUMGIL_KEY_PREFIX));
    console.error('이음길 키 발급 파일 생성 · ID ' + id + ' · 만료 ' + new Date(expiresAt).toISOString());
  } catch {
    console.error('이음길 키 발급 파일을 만들지 못했습니다');
    process.exitCode = 1;
  }
}
