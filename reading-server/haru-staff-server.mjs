import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { readFile, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowedStaffRoute } from './haru-staff-routes.mjs';
import { handleHaru, haruBodyLimit, weeklyAgg } from './haru-api.mjs';
import { haruStore } from './worker.mjs';
import { createLocalKv } from './local-kv.mjs';
import { stampServiceWorker } from './sw-version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const digest = s => createHash('sha256').update(s).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const hashPassword = (password, salt) => scryptSync(password, salt, 32).toString('hex');
const validPassword = p => typeof p === 'string' && p.length >= 8 && Buffer.byteLength(p) <= 256;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26'];
/* WB 앱 계정 규칙(2026-11-15 대표): 대표 whdudwns33, 선생님 wb+한글 이름(NFC). 처음 암호는 3일만 통한다. */
const ACCOUNT_ID = /^(?:whdudwns33|wb[가-힣a-z0-9._-]{1,62})$/u;
const TEMP_TTL = 3 * 86400000;
const STUDENT_TOKEN_TTL_S = 30 * 86400, PEND_TTL_S = 1800;
const hex = () => randomBytes(16).toString('hex');
/* 이 서버는 하루브레인 하나만 — 워커의 '재원생(apps 없음)=전부 허용'을 물려받지 않는다.
   명부를 옮길 때 apps 에 'haru' 를 적어 넣고(분리 계획), 로그인·토큰 발급·사용 세 곳이 같은 판정을 쓴다. */
const haruStudent = s => !!s && Array.isArray(s.apps) && s.apps.includes('haru');
/* haru/sw.js 의 SHELL 과 같은 목록 — 내용이 바뀌면 캐시 이름이 바뀌게 */
const SHELL = ['index.html', 'strings.js', 'plan.js', 'mastery.js', 'srs.js', 'cause.js', 'probe.js', 'preview.js', 'manifest.webmanifest', 'icon.svg'];
/* 학생 쪽 공개 파일 — build-dist.mjs 의 HARU_FILES 와 같은 목록(haru-local.test.mjs 가 둘을 맞춰 본다).
   생성기(gen.js)·정답 든 샘플 팩·플랜 입력본은 여기 없다 — 워커 배포에도 없다. */
export const HARU_FILES = ['index.html', 'parent.html', 'guide.html', 'strings.js', 'plan.js', 'mastery.js', 'srs.js', 'cause.js', 'probe.js', 'preview.js', 'atoms.json', 'sw.js', 'manifest.webmanifest', 'icon.svg'];

export async function createStaffServer(config) {
  /* 두 모드: dataDir 이 있으면 학생 기록까지 이 맥이 정본(로컬 모드), 없으면 예전처럼 전용 워커에 관리 API만 넘긴다. */
  const local = typeof config.dataDir === 'string' && path.isAbsolute(config.dataDir);
  if ((!local && (!/^https:\/\/[^/]+$/.test(config.backend) || !config.secret)) || !/^https:\/\/[^/]+$/.test(config.publicOrigin)) throw new Error('서버 주소·전용 키(또는 dataDir) 설정이 필요합니다.');
  await mkdir(config.privateDir, { recursive: true });
  let kv = null, store = null;
  if (local) { await mkdir(config.dataDir, { recursive: true }); kv = createLocalKv(path.join(config.dataDir, 'haru.sqlite')); store = haruStore({ DB: kv }); }
  const atomsFallback = async () => JSON.parse(await readFile(path.join(ROOT, 'haru/atoms.json'), 'utf8'));
  const runHaru = (p, method, who, query, getBody) => handleHaru({ path: p, method, who, query, getBody, store, atomsFallback, randomToken: hex });
  const db = new DatabaseSync(path.join(config.privateDir, 'accounts.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT NOT NULL,salt TEXT NOT NULL,hash TEXT NOT NULL,must_change INTEGER NOT NULL DEFAULT 1,revision INTEGER NOT NULL DEFAULT 1,failures INTEGER NOT NULL DEFAULT 0,locked_until INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS credentials(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL,kind TEXT NOT NULL,label TEXT NOT NULL,revision INTEGER NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS audit(time TEXT NOT NULL,user_id TEXT NOT NULL,action TEXT NOT NULL,status INTEGER NOT NULL); `);
  /* 예전 계정 표에는 기한 칸이 없다 — 0 은 '기한 없음'. 다만 아직 처음 암호를 안 바꾼 계정은
     처음 암호 바꾸기가 바깥(터널)에도 열리므로, 칸을 처음 만들 때 그런 계정에도 오늘부터 3일 기한을 건다. */
  if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'temp_until')) {
    db.exec('ALTER TABLE users ADD COLUMN temp_until INTEGER NOT NULL DEFAULT 0');
  }
  // 칸이 이미 있어도(앞 커밋이 만든 DB) 처음 암호를 안 바꾼 무기한 행은 매번 기동 때 기한을 건다 — 한 번 걸리면 0 이 아니라 다시 안 바뀐다
  db.prepare('UPDATE users SET temp_until=? WHERE must_change=1 AND temp_until=0').run(Date.now() + TEMP_TTL);
  const audit = (id, action, status) => db.prepare('INSERT INTO audit VALUES(?,?,?,?)').run(new Date().toISOString(), id, action, status);
  const checkSeed = (id, name, password) => {
    id = typeof id === 'string' ? id.normalize('NFC') : id;
    // 처음 암호 0000 은 대표 규칙(2026-11-15)이라 허용하되, 빈 값·4자 미만은 막는다 — 3일 기한·짧은 첫 세션이 나머지를 맡는다
    if (!ACCOUNT_ID.test(id) || typeof name !== 'string' || !name.trim() || typeof password !== 'string' || password.length < 4 || Buffer.byteLength(password) > 256) throw new Error('계정 입력을 확인해 주세요.');
    return id;
  };
  /* 돌려주는 값: 'created' | 'kept'(이미 있어 그대로) */
  const seed = (id, name, password) => {
    id = checkSeed(id, name, password);
    const salt = token();
    return db.prepare('INSERT OR IGNORE INTO users(id,name,salt,hash,temp_until) VALUES(?,?,?,?,?)').run(id, name, salt, hashPassword(password, salt), Date.now() + TEMP_TTL).changes ? 'created' : 'kept';
  };
  /* 처음 암호 다시 내기(기한 지남·분실) — 서버 명령(--seed 에 reset:true)으로만. 모든 세션·키를 끊는다. 'reset' | 'missing' */
  const reset = (id, name, password) => {
    id = checkSeed(id, name, password);
    const salt = token();
    const n = db.prepare('UPDATE users SET salt=?,hash=?,must_change=1,temp_until=?,revision=revision+1,failures=0,locked_until=0 WHERE id=?').run(salt, hashPassword(password, salt), Date.now() + TEMP_TTL, id).changes;
    if (!n) return 'missing';
    db.prepare('DELETE FROM credentials WHERE user_id=?').run(id);
    audit(id, '처음 암호 다시 냄', 200);
    return 'reset';
  };
  const tempExpired = u => !!(u.must_change && u.temp_until && Date.now() > u.temp_until);
  const issue = (user, kind, label, duration, until) => {
    const value = token(), expires = until ?? Date.now() + duration;
    db.prepare('DELETE FROM credentials WHERE expires<?').run(Date.now());
    db.prepare('INSERT INTO credentials VALUES(?,?,?,?,?,?)').run(digest(value), user.id, kind, label, user.revision, expires);
    return { token: value, expires };
  };
  const identify = req => {
    const value = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1];
    if (!value) fail(401, '로그인이 필요합니다.');
    const row = db.prepare('SELECT c.*,u.name,u.must_change,u.temp_until,u.revision AS current_revision FROM credentials c JOIN users u ON u.id=c.user_id WHERE c.hash=? AND c.expires>?').get(digest(value), Date.now());
    if (!row || row.revision !== row.current_revision) fail(401, '로그인이 만료됐습니다.');
    return { ...row, id: row.user_id };
  };
  const body = async (req, limit = 8192) => {
    let bytes = 0; const chunks = [];
    for await (const part of req) { bytes += part.length; if (bytes > limit) fail(413, '요청이 너무 큽니다.'); chunks.push(part); }
    try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'JSON 객체가 필요합니다.'); return value; }
    catch (e) { if (e.status) throw e; fail(400, 'JSON 형식을 확인해 주세요.'); }
  };
  const loginAttempts = new Map();
  const proxy = async (user, method, target, data) => {
    if (!['GET', 'POST', 'DELETE'].includes(method) || (data != null && (typeof data !== 'object' || Array.isArray(data)))) fail(400, '메서드·본문 형식을 확인해 주세요.');
    if (typeof target !== 'string' || !/^\/api\/haru\/admin\/[a-z/]+(?:\?[^#]*)?$/.test(target)) fail(403, '허용되지 않은 API 경로입니다.');
    const base = local ? 'http://haru.local' : config.backend;
    const url = new URL(target, base);
    if (url.origin !== base || !allowedStaffRoute(method, url.pathname)) fail(403, '대비 앱 관리자 API만 사용할 수 있습니다.');
    if (local) {
      const out = await runHaru(url.pathname, method, { admin: true }, url.searchParams, async () => data || {});
      audit(user.id, method + ' ' + url.pathname, out.status);
      return out;
    }
    const encoded = data == null ? undefined : JSON.stringify(data);
    if (encoded && Buffer.byteLength(encoded) > haruBodyLimit(url.pathname)) fail(413, '요청이 너무 큽니다.');
    const response = await (config.fetch || fetch)(url, { method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + config.secret, 'Content-Type': 'application/json' }, body: encoded });
    audit(user.id, method + ' ' + url.pathname, response.status);
    return { status: response.status, body: await response.json() };
  };
  const server = http.createServer(async (req, res) => {
    const send = (status, value, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' });
      // 파일 바이트(Buffer)는 그대로 — JSON 정적 파일을 다시 직렬화하면 {type,data} 가 된다
      res.end(Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value));
    };
    try {
      const host = req.headers.host || '';
      if (![new URL(config.publicOrigin).host, '127.0.0.1:' + config.port, 'localhost:' + config.port].includes(host)) fail(403, '등록되지 않은 주소입니다.');
      const url = new URL(req.url, config.publicOrigin), p = url.pathname, m = req.method;
      if (req.headers.origin && ![config.publicOrigin, 'http://127.0.0.1:' + config.port, 'http://localhost:' + config.port].includes(req.headers.origin)) fail(403, '다른 사이트의 요청은 허용하지 않습니다.');
      if (p === '/healthz' && m === 'GET') return send(200, { ok: true, app: 'haru-staff' });
      if (p === '/api/haru/staff/login' && m === 'POST') {
        const b = await body(req);
        if (typeof b.id !== 'string' || b.id.length > 64 || typeof b.password !== 'string' || Buffer.byteLength(b.password) > 256) fail(400, '아이디·비밀번호를 확인해 주세요.');
        const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
        const now = Date.now();
        for (const [key, v] of loginAttempts) if (v.until < now) loginAttempts.delete(key);
        const rate = loginAttempts.get(ip) || { count: 0, until: now + 300000 };
        if (++rate.count > 20 || loginAttempts.size > 10000) fail(429, '잠시 후 다시 시도해 주세요.');
        loginAttempts.set(ip, rate);
        const u = db.prepare('SELECT * FROM users WHERE id=?').get(b.id.normalize('NFC'));
        if (u?.locked_until > now) fail(429, '5분 후 다시 시도해 주세요.');
        const salt = u?.salt || '없는계정비교용고정소금';
        const actual = Buffer.from(hashPassword(b.password, salt), 'hex');
        const match = timingSafeEqual(actual, Buffer.from(u?.hash || '0'.repeat(64), 'hex'));
        if (!u || !match) {
          if (u) db.prepare('UPDATE users SET failures=failures+1,locked_until=CASE WHEN failures>=4 THEN ? ELSE 0 END WHERE id=?').run(now + 300000, u.id);
          audit(b.id, '로그인 실패', 401); fail(401, '아이디·비밀번호가 맞지 않습니다.');
        }
        if (tempExpired(u)) { audit(u.id, '처음 암호 기한 지남', 403); fail(403, '처음 암호 기한(3일)이 지났습니다. 대표에게 다시 받아 주세요.'); }
        db.prepare('UPDATE users SET failures=0,locked_until=0 WHERE id=?').run(u.id);
        audit(u.id, '로그인', 200);
        // 처음 암호로 받은 세션은 암호 바꾸기 한 번 몫 — 15분, 그리고 3일 기한을 넘지 않는다
        // 절대 시각으로 계산 — 처리 시간만큼 계정 기한을 넘지 않게
        const t0 = Date.now(), until = u.must_change ? Math.min(t0 + 15 * 60000, u.temp_until || Infinity) : t0 + 12 * 3600000;
        return send(200, { ...issue(u, 'session', '웹 로그인', 0, until), mustChange: !!u.must_change, id: u.id, name: u.name, role: 'haru-admin' });
      }
      if (local && isStudentPath(p)) { const out = await student(req, url, p, m); return send(out.status, out.body); }
      if (p.startsWith('/api/') || p === '/mcp') {
        const u = identify(req);
        if (u.must_change && (p !== '/api/haru/staff/password' || m !== 'POST')) fail(403, '먼저 비밀번호를 변경해 주세요.');
        if (tempExpired(u)) fail(403, '처음 암호 기한(3일)이 지났습니다. 대표에게 다시 받아 주세요.');
        if (p === '/api/haru/staff/password' && m === 'POST') {
          if (u.kind !== 'session') fail(403, '웹 로그인 후 변경해 주세요.');
          const b = await body(req);
          const record = db.prepare('SELECT * FROM users WHERE id=?').get(u.id);
          if (typeof b.currentPassword !== 'string' || Buffer.byteLength(b.currentPassword) > 256 || !validPassword(b.password)) fail(400, '새 비밀번호는 8자 이상 256바이트 이내로 입력해 주세요.');
          if (b.currentPassword === b.password || !timingSafeEqual(Buffer.from(hashPassword(b.currentPassword, record.salt), 'hex'), Buffer.from(record.hash, 'hex'))) fail(400, '현재 비밀번호와 새 비밀번호를 확인해 주세요.');
          // 해시(scrypt, 수십 ms)를 먼저 계산한 뒤 세션 만료를 보고, 계정 버전·처음 암호 기한은 저장하는 그 UPDATE 의 조건으로 건다 — 확인과 저장 사이에 틈이 없게
          const salt = token(), hash = hashPassword(b.password, salt), now2 = Date.now();
          if (now2 >= u.expires) fail(401, '로그인이 만료됐습니다.');
          const saved = db.prepare('UPDATE users SET salt=?,hash=?,must_change=0,temp_until=0,revision=revision+1 WHERE id=? AND revision=? AND (must_change=0 OR temp_until=0 OR temp_until>?)')
            .run(salt, hash, u.id, record.revision, now2).changes;
          if (!saved) {
            if (tempExpired(db.prepare('SELECT must_change,temp_until FROM users WHERE id=?').get(u.id) || {})) fail(403, '처음 암호 기한(3일)이 지났습니다. 대표에게 다시 받아 주세요.');
            fail(409, '다른 곳에서 먼저 바뀌었습니다. 다시 로그인해 주세요.');
          }
          db.prepare('DELETE FROM credentials WHERE user_id=?').run(u.id);
          audit(u.id, '비밀번호 변경·모든 키 폐기', 200);
          return send(200, { ok: true, message: '변경했습니다. 새 비밀번호로 다시 로그인해 주세요.' });
        }
        if (p === '/api/haru/staff/logout' && m === 'POST') {
          db.prepare('DELETE FROM credentials WHERE hash=?').run(u.hash); return send(200, { ok: true });
        }
        /* 학생 연동 승인 — 로컬 모드에서만. 학생이 코드를 넣으면 여기 줄이 생기고, 선생님이 눌러야 기기에 토큰이 나간다. */
        // 승인은 웹에 로그인한 선생님만 — 외부 도구에 맡긴 API 키로는 기기 연동을 열 수 없다
        if (local && (p === '/api/haru/staff/pending' || p === '/api/haru/staff/approve') && u.kind !== 'session') fail(403, '학생 연동 승인은 웹 로그인이 필요합니다.');
        if (local && p === '/api/haru/staff/pending' && m === 'GET') {
          const list = [];
          for (const k of (await kv.list({ prefix: 'pend:' })).keys) {
            const r = await kv.get(k.name, 'json');
            if (r && r.state === 'waiting') list.push({ nonce: k.name.slice(5), code: r.code, name: r.name, cls: r.cls, grade: r.grade, device: r.device, at: r.at });
          }
          return send(200, { pending: list });
        }
        if (local && p === '/api/haru/staff/approve' && m === 'POST') {
          const b = await body(req);
          const nonce = typeof b.nonce === 'string' && /^[a-f0-9]{32}$/.test(b.nonce) ? b.nonce : '';
          const r = nonce && await kv.get('pend:' + nonce, 'json');
          if (!r || r.state !== 'waiting') fail(404, '연동 요청이 없거나 만료됐습니다.');
          r.state = b.approve === true ? 'approved' : 'denied';
          // 워커와 같은 계약: 승인은 30분(학생 기기가 잠깐 잠들어도 받아 가게), 거절은 5분
          await kv.put('pend:' + nonce, JSON.stringify(r), { expirationTtl: r.state === 'approved' ? PEND_TTL_S : 300 });
          audit(u.id, '학생 연동 ' + (r.state === 'approved' ? '승인' : '거절') + ' ' + r.code, 200);
          return send(200, { ok: true, state: r.state });
        }
        if (p === '/api/haru/staff/me' && m === 'GET') return send(200, { id: u.id, name: u.name, role: 'haru-admin', kind: u.kind });
        if (p === '/api/haru/staff/keys') {
          if (u.kind !== 'session') fail(403, 'API 키 관리는 웹 로그인이 필요합니다.');
          if (m === 'GET') return send(200, { keys: db.prepare("SELECT hash AS id,label,expires FROM credentials WHERE user_id=? AND kind='api' AND expires>?").all(u.id, Date.now()) });
          const b = await body(req);
          if (m === 'POST') {
            if (typeof b.label !== 'string' || !b.label.trim() || b.label.length > 60) fail(400, '키 이름은 1~60자입니다.');
            if (db.prepare("SELECT count(*) AS n FROM credentials WHERE user_id=? AND kind='api' AND expires>?").get(u.id, Date.now()).n >= 10) fail(400, '사용하지 않는 키를 먼저 폐기해 주세요.');
            audit(u.id, 'API 키 발급', 200); return send(200, issue(u, 'api', b.label.trim(), 90 * 86400000));
          }
          if (m === 'DELETE' && typeof b.id === 'string') {
            db.prepare("DELETE FROM credentials WHERE hash=? AND user_id=? AND kind='api'").run(b.id, u.id);
            audit(u.id, 'API 키 폐기', 200); return send(200, { ok: true });
          }
        }
        if (p === '/mcp') {
          if (m !== 'POST') return send(405, { error: 'MCP는 POST 요청을 사용합니다.' });
          const b = await body(req, 4718592);
          if (b.jsonrpc !== '2.0' || typeof b.method !== 'string' || (b.id != null && !['number', 'string'].includes(typeof b.id))) fail(400, 'JSON-RPC 형식을 확인해 주세요.');
          if (req.headers['mcp-protocol-version'] && !protocols.includes(req.headers['mcp-protocol-version'])) fail(400, '지원하지 않는 MCP 버전입니다.');
          if (b.id == null) { if (b.method !== 'notifications/initialized') fail(400, '지원하지 않는 알림입니다.'); res.writeHead(202); return res.end(); }
          let result;
          if (b.method === 'initialize') result = { protocolVersion: protocols.includes(b.params?.protocolVersion) ? b.params.protocolVersion : protocols[0], capabilities: { tools: {} }, serverInfo: { name: 'wb-haru', version: '1.0.0' } };
          else if (b.method === 'ping') result = {};
          else if (b.method === 'tools/list') result = { tools: [{ name: 'haru_admin_request', description: '영재원 대비 삼육중 화산중 영선중 용정중 컨설팅 앱웹 관리자 API. 조회·등록·자료·플랜·현황·내보내기·파기를 수행합니다. 파기는 사용자가 구체적으로 요청할 때만 실행하세요.', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }, inputSchema: { type: 'object', required: ['method', 'path'], additionalProperties: false, properties: { method: { type: 'string', enum: ['GET', 'POST', 'DELETE'] }, path: { type: 'string', description: '/api/haru/admin/로 시작하는 기존 관리자 경로' }, body: { type: 'object' } } } }] };
          else if (b.method === 'tools/call') {
            if (b.params?.name !== 'haru_admin_request') return send(200, { jsonrpc: '2.0', id: b.id, error: { code: -32602, message: '알 수 없는 도구입니다.' } });
            const a = b.params.arguments || {};
            try { const out = await proxy(u, a.method, a.path, a.body); result = { content: [{ type: 'text', text: JSON.stringify(out.body) }], isError: out.status >= 400 }; }
            catch (e) { result = { content: [{ type: 'text', text: e.status ? e.message : 'API 연결을 확인해 주세요.' }], isError: true }; }
          } else return send(200, { jsonrpc: '2.0', id: b.id, error: { code: -32601, message: '지원하지 않는 메서드입니다.' } });
          return send(200, { jsonrpc: '2.0', id: b.id, result });
        }
        const out = await proxy(u, m, p + url.search, m === 'GET' ? null : await body(req, haruBodyLimit(p)));
        return send(out.status, out.body);
      }
      if (m !== 'GET' && m !== 'HEAD') fail(405, '허용되지 않은 요청입니다.');
      if (p === '/' || p === '/haru/v2') { res.writeHead(302, { Location: '/haru/v2/' }); return res.end(); }
      if (p === '/haru/staff') { res.writeHead(302, { Location: '/haru/staff/' }); return res.end(); }
      let file;
      if (p === '/haru/staff/') file = 'reading-server/haru-staff.html';
      else if (p === '/admin/haru-admin.html') file = 'reading-server/public/haru-admin.html';
      else if (p === '/admin/admin-login.js') file = 'reading-server/public/admin-login.js';
      else if (p === '/haru/plan.js' || p === '/haru/icon.svg') file = p.slice(1);
      else if (p.startsWith('/haru/v2/') && !p.includes('%') && /\.(html|css|js|json|svg|png|jpg)$/.test(p.endsWith('/') ? p + 'index.html' : p)) file = (p.endsWith('/') ? p + 'index.html' : p).slice(1);
      else if (local && p === '/haru') { res.writeHead(302, { Location: '/haru/' }); return res.end(); }
      else if (local && p.startsWith('/haru/') && HARU_FILES.includes(p === '/haru/' ? 'index.html' : p.slice('/haru/'.length))) file = 'haru/' + (p === '/haru/' ? 'index.html' : p.slice('/haru/'.length));
      else if (local && p.startsWith('/haru/')) fail(404, '없는 주소입니다.');
      else if (p.startsWith('/haru/')) { res.writeHead(302, { Location: 'https://wb-reading.whdudwns33.workers.dev' + p + url.search }); return res.end(); }
      else fail(404, '없는 주소입니다.');
      const full = path.resolve(ROOT, file);
      if (!full.startsWith(ROOT + path.sep)) fail(403, '허용되지 않은 파일입니다.');
      let content;
      // 실제 경로가 허용한 그 파일 자체여야 한다 — 허용 자리에 심볼릭 링크가 놓이면(저장소 안 다른 파일이라도) 내주지 않는다
      try { if ((await realpath(full)) !== path.join(await realpath(ROOT), file)) fail(403, '허용되지 않은 파일입니다.'); content = await readFile(full); }
      catch (e) { if (e.status) throw e; fail(404, '파일이 없습니다.'); }
      if (p === '/admin/haru-admin.html') {
        content = content.toString().replace("function renderLogin(msg){", "function renderLogin(msg){location.replace('/haru/staff/');return;");
        /* 로컬 모드에는 진로독서 관리(/admin/)가 없다 — 승인 자리를 바로 안내한다 */
        if (local) content = content.replace('진로독서 관리 화면(/admin/)에서 승인하세요.', '개인 계정 화면(/haru/staff/)의 [학생 연동 승인]에서 승인하세요.')
          .replace('학생 앱 연동 승인(연동 승인 대기)·퇴원 처리·백업은 <a href="/admin/">/admin/</a> 에서 합니다. 퇴원 처리는 삼육중 및 영재원 대비 기록도 함께 지웁니다.', '학생 앱 연동 승인은 <a href="/haru/staff/">개인 계정 화면</a>의 [학생 연동 승인]에서 합니다.');
        content = content.replace("$('#btnLogout').onclick=()=>{", "$('#btnLogout').onclick=async()=>{await fetch('/api/haru/staff/logout',{method:'POST',headers:{Authorization:'Bearer '+TOKEN}}).catch(()=>{});");
        content = content.replace('<main', '<p style="margin:12px 20px"><a href="/haru/staff/">개인 계정 · API/MCP 설정</a></p><main');
      }
      if (file === 'haru/sw.js') content = stampServiceWorker(full, SHELL.map(f => path.join(ROOT, 'haru', f)), 'wbh-shell').source;
      if (file.startsWith('haru/v2/') && file.endsWith('.html')) content = content.toString().replace('</nav>', '<a href="/haru/staff/">교사·관리자 로그인</a></nav>');
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json' };
      return send(200, m === 'HEAD' ? '' : content, types[path.extname(file)]);
    } catch (e) { send(e.status || 502, { error: e.status ? e.message : '서버 연결을 확인해 주세요.' }); }
  });
  /* 학생 쪽 — 워커(worker.mjs)의 /api/login · /api/login/status · /api/token/refresh · /api/haru/* 계약을 그대로 따른다.
     학생 앱(haru/index.html)을 고치지 않고 주소만 옮기기 위해서다. */
  function isStudentPath(p) {
    return p === '/api/login' || p === '/api/login/status' || p === '/api/token/refresh'
      || (p.startsWith('/api/haru/') && !p.startsWith('/api/haru/staff/') && !p.startsWith('/api/haru/admin/'));
  }
  const studentAttempts = new Map();
  async function newStudentToken(code) {
    const t = hex();
    await kv.put('token:' + t, JSON.stringify({ code, admin: false }), { expirationTtl: STUDENT_TOKEN_TTL_S });
    return t;
  }
  async function student(req, url, p, m) {
    if (p === '/api/login' && m === 'POST') {
      const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress, now = Date.now();
      for (const [key, v] of studentAttempts) if (v.until < now) studentAttempts.delete(key);
      const rate = studentAttempts.get(ip) || { count: 0, until: now + 900000 };
      if (rate.count >= 20 || studentAttempts.size > 10000) return { status: 429, body: { error: '시도가 너무 많아요. 15분 뒤 다시 해 주세요.' } };
      const b = await body(req, 4096);
      const code = typeof b.code === 'string' ? b.code.trim().slice(0, 40) : '';
      const stu = code && await store.getStudent(code);
      /* 다른 앱 학생 코드로는 열리지 않는다 — 이 서버는 하루브레인 학생만 받는다 */
      if (!stu || !haruStudent(stu)) { rate.count++; studentAttempts.set(ip, rate); return { status: 401, body: { error: '등록되지 않은 학생 코드예요. 선생님께 확인해 주세요.' } }; }
      const nonce = hex();
      await kv.put('pend:' + nonce, JSON.stringify({ code: stu.code, name: stu.name, cls: stu.cls || '', grade: stu.grade || '',
        device: String(b.device || '').slice(0, 40), at: new Date(now).toISOString(), state: 'waiting' }), { expirationTtl: PEND_TTL_S });
      return { status: 200, body: { pending: true, nonce, name: stu.name } };
    }
    if (p === '/api/login/status' && m === 'GET') {
      const nonce = url.searchParams.get('n') || '';
      const rec = /^[a-f0-9]{32}$/.test(nonce) ? await kv.get('pend:' + nonce, 'json') : null;
      if (!rec) return { status: 404, body: { error: '연동 요청이 만료됐어요. 코드를 다시 입력해 주세요.' } };
      if (rec.state === 'denied') { await kv.delete('pend:' + nonce); return { status: 200, body: { denied: true } }; }
      if (rec.state !== 'approved') return { status: 200, body: { pending: true, name: rec.name } };
      const stu = await store.getStudent(rec.code);
      if (!haruStudent(stu)) return { status: 404, body: { error: '학생 정보를 찾을 수 없어요.' } };
      await kv.delete('pend:' + nonce);
      return { status: 200, body: { token: await newStudentToken(stu.code), student: { code: stu.code, name: stu.name, grade: stu.grade || '', cls: stu.cls || '' } } };
    }
    if (p === '/api/haru/parent' && m === 'GET') return runHaru(p, 'GET', null, url.searchParams, async () => ({}));
    const t = /^Bearer ([a-f0-9]{32})$/.exec(req.headers.authorization || '')?.[1];
    const who = t && await kv.get('token:' + t, 'json');
    if (!who || who.admin) return { status: 401, body: { error: '로그인이 필요합니다.' } };
    if (!haruStudent(await store.getStudent(who.code))) return { status: 403, body: { error: '이 앱의 이용 대상이 아니에요.' } };
    if (p === '/api/token/refresh') {
      if (m !== 'POST') return { status: 405, body: { error: '허용되지 않은 요청입니다.' } };
      return { status: 200, body: { token: await newStudentToken(who.code), exp: new Date(Date.now() + STUDENT_TOKEN_TTL_S * 1000).toISOString() } };
    }
    return runHaru(p, m, { code: who.code, admin: false }, url.searchParams, () => body(req, haruBodyLimit(p)));
  }
  /* 주간 익명 집계 — 워커 크론 '10 18 * * *'(03:10 KST)과 같은 때, 하루 한 번 */
  let aggDay = '';
  const aggTimer = local ? setInterval(() => {
    const k = new Date(Date.now() + 9 * 3600000), day = k.toISOString().slice(0, 10);
    if (k.getUTCHours() === 3 && k.getUTCMinutes() >= 10 && aggDay !== day) { aggDay = day; weeklyAgg(store, Date.now()).catch(e => console.error('[haru] 주간 집계 실패', e.message)); }
  }, 60000) : null;
  aggTimer?.unref();
  server.on('close', () => { if (aggTimer) clearInterval(aggTimer); kv?.close(); });
  server.requestTimeout = 35000;
  server.headersTimeout = 10000;
  return { server, db, seed, reset, kv, store };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configPath = process.env.WB_HARU_CONFIG;
  if (!configPath) throw new Error('WB_HARU_CONFIG에 비공개 설정 경로를 지정해 주세요.');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const app = await createStaffServer(config);
  if (process.argv.includes('--seed')) {
    const users = JSON.parse(await readFile(process.env.WB_HARU_SEED, 'utf8'));
    // 결과를 계정마다 찍는다 — 'kept' 를 '준비 완료'로 뭉개면 다시 낸 줄 알고 기다리게 된다
    for (const u of users) console.log(u.id + ': ' + (u.reset === true ? app.reset(u.id, u.name, u.password) : app.seed(u.id, u.name, u.password)));
    app.db.close();
  } else {
    app.server.listen(config.port, '127.0.0.1', () => console.log('대비 앱 접속 서버 준비: 127.0.0.1:' + config.port));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.server.close(() => { app.db.close(); process.exit(0); }));
  }
}
