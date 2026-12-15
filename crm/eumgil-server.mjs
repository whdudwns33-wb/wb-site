// 이음길 수신은 맥 루프백 전용이다. 공개 Worker나 터널의 라우터에는 등록하지 않는다.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import CORE from './crm-core.js';
import { isPlainObject } from './crm-shared.mjs';

const MAX_BYTES = 64000;
const BLOCKED = ['origin', 'sec-fetch-site', 'forwarded', 'x-forwarded-for', 'cf-connecting-ip'];
const FIELDS = ['ref', 'group', 'product', 'stage', 'amount', 'reason', 'channel', 'grade'];
const INSERT = `INSERT INTO crm_eumgil_results
  (ref,product_group,product,stage,amount,reason,channel,grade,received_at)
  VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(ref) DO NOTHING`;

function paramsOf(body) {
  if (!isPlainObject(body) || Object.keys(body).some(k => !FIELDS.includes(k))) return null;
  const { group, product, stage, amount, reason, channel = 'unknown', grade } = body;
  const ref = Number.isSafeInteger(body.ref) ? String(body.ref) : body.ref;
  if (typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(ref)) return null;
  if (!['학원 수업', '센터 검사', '컨설팅', '유료 프로그램', '함께해요'].includes(group)) return null;
  if (typeof product !== 'string' || !product.trim() || /[\x00-\x1f]/.test(product)) return null;
  if (CORE.hasPii(ref.replace(/[_.:]/g, '')) || CORE.hasPii(product) || CORE.hasPii(product.replace(/[\s.()]/g, ''))) return null;
  if (!Number.isSafeInteger(amount) || amount < 0) return null;
  if (stage === '성사' ? reason !== '' : stage !== '미성사' || amount !== 0 || !CORE.LOST_REASONS.includes(reason)) return null;
  if (!['phone', 'visit', 'web', 'referral', 'other', 'unknown'].includes(channel)) return null;
  if (typeof grade !== 'string' || !/^(?:유아|초[1-6]|[중고][1-3]|기타)?$/.test(grade)) return null;
  return [ref, group, product, stage, amount, reason, channel, grade, Date.now()];
}

function readSetting(file) {
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}
const digest = value => createHash('sha256').update(value).digest();
export function salesHash(file) {
  const key = readSetting(file);
  return /^[!-~]+$/.test(key) ? digest(key) : null;
}

// D1의 고정 쿼리만 실행한다. 응답 유실·오류 때는 이음길이 같은 ref로 다시 보낸다.
export function d1Writer(config, send = fetch) {
  const { account, database, token } = config;
  if (!/^[a-f0-9]{32}$/i.test(account) || !/^[a-f0-9-]{36}$/i.test(database) || !token) return null;
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/d1/database/' + database + '/query';
  return async params => {
    const res = await send(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: INSERT, params })
    });
    if (!res.ok) throw new Error('D1');
    const data = await res.json();
    const result = data.result?.[0];
    if (!data.success || !result?.success || ![0, 1].includes(result.meta?.changes)) throw new Error('D1');
    return result.meta.changes;
  };
}

export function createEumgilServer(keyHash, write) {
  return http.createServer(async (req, res) => {
    function reply(status, code) {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(status === 200 ? { result: code } : { error: code }));
    }
    const h = req.headers;
    if (req.socket.remoteAddress !== '127.0.0.1' || h.host !== '127.0.0.1:' + req.socket.localPort ||
        BLOCKED.some(name => Object.hasOwn(h, name))) return reply(403, 'forbidden');
    if (req.url !== '/api/ext/eumgil-result') return reply(404, 'path');
    if (req.method !== 'POST') return reply(405, 'method');
    if (!keyHash || !write) return reply(503, 'offline');
    const bearer = /^Bearer ([!-~]+)$/.exec(h.authorization || '');
    if (!bearer || !timingSafeEqual(keyHash, digest(bearer[1]))) return reply(403, 'auth');
    if (Number(h['content-length']) > MAX_BYTES) return reply(413, 'size');
    if (h['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(400, 'type');
    let params;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BYTES) return reply(413, 'size');
        chunks.push(chunk);
      }
      params = paramsOf(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
    } catch { return reply(400, 'json'); }
    if (!params) return reply(400, 'invalid');
    try { return reply(200, await write(params) ? 'created' : 'same'); }
    catch { return reply(503, 'storage'); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    'sales-key': { type: 'string' }, 'd1-config': { type: 'string' }, port: { type: 'string', default: '18854' }
  } });
  let writer;
  try { writer = d1Writer(JSON.parse(readSetting(values['d1-config']))); } catch { writer = null; }
  createEumgilServer(salesHash(values['sales-key']), writer).listen(Number(values.port), '127.0.0.1');
}
