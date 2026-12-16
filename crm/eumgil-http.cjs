'use strict';
// Wrangler 설치본의 node_modules를 NODE_PATH로 지정해 실행한다. 로컬 workerd와 일회용 D1만 사용한다.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Miniflare, convertV4MiniflareOptions } = require('miniflare');
const { buildSync } = require('esbuild');

async function main() {
  const bundle = buildSync({ entryPoints: [path.join(__dirname, 'worker.mjs')], bundle: true, format: 'esm', write: false });
  const options = { cf: false, modules: true, script: bundle.outputFiles[0].text, host: '127.0.0.1', port: 0,
    compatibilityDate: '2026-08-01', d1Databases: ['DB'], outboundService: () => new Response(null, { status: 503 }) };
  const mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
  try {
    const url = new URL('/api/integrations/eumgil/result', await mf.ready);
    assert.equal(url.hostname, '127.0.0.1');
    const db = await mf.getD1Database('DB');
    for (const name of ['001_crm.sql', '004_mcp_keys.sql', '007_eumgil_results.sql']) {
      const sql = fs.readFileSync(path.join(__dirname, 'migrations', name), 'utf8').replace(/^--.*$/gm, '');
      for (const stmt of sql.split(/;\s*(?=CREATE |$)/).filter(s => s.trim())) await db.prepare(stmt).run();
    }
    const fixture = 'egl_' + 'x'.repeat(43);
    await db.prepare("INSERT INTO wb_mcp_keys(id,owner,token_hash,name,scope,created_at,expires_at) VALUES ('test','eumgil',?,'합성','write',1,?)")
      .bind(createHash('sha256').update(fixture).digest('hex'), Date.now() + 60000).run();
    const sample = { ref: 'eumgil-42', group: '센터 검사', product: '웩슬러 지능', stage: '성사',
      amount: 100000, reason: '', channel: 'phone', grade: '초1' };
    async function post(body, status, token = fixture) {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = 'Bearer ' + token;
      const res = await fetch(url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers, redirect: 'error' });
      const data = await res.json();
      assert.equal(res.status, status);
      return data.result;
    }
    await post(sample, 401, '');
    await post(sample, 401, 'egl_' + 'y'.repeat(43));
    await post({ ...sample, enrollId: 1 }, 400);
    await post({ ...sample, product: '010-0000-0001' }, 400);
    const text = JSON.stringify(sample);
    const full = text + ' '.repeat(64000 - Buffer.byteLength(text));
    await post(full + ' ', 413);
    assert.deepEqual((await Promise.all([post(full, 200), post(sample, 200)])).sort(), ['created', 'same']);
    assert.equal(await post({ ...sample, ref: 'eumgil-43', stage: '미성사', reason: 'P', amount: 0 }, 200), 'created');
    await db.prepare("UPDATE wb_mcp_keys SET expires_at=2 WHERE id='test'").run();
    await post(sample, 401);
    await db.prepare("UPDATE wb_mcp_keys SET expires_at=?, revoked_at=3 WHERE id='test'").bind(Date.now() + 60000).run();
    await post(sample, 401);
    assert.equal(await db.prepare('SELECT count(*) n FROM crm_eumgil_results').first('n'), 2);
    assert.equal(await db.prepare('SELECT sum(amount) n FROM crm_eumgil_results').first('n'), 100000);
    for (const table of ['crm_documents', 'crm_sync_queue']) assert.equal(await db.prepare('SELECT count(*) n FROM ' + table).first('n'), 0);
    console.log('이음길 workerd HTTP 10건 및 D1 저장·격리 통과');
  } finally { await mf.dispose(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
