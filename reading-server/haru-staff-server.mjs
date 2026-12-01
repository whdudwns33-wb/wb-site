import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { access, readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowedStaffRoute } from './haru-staff-routes.mjs';
import { haruBodyLimit } from './haru-api.mjs';
import { createMcp, MAX_BODY_BYTES } from './haru-read-mcp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const digest = s => createHash('sha256').update(s).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const hashPassword = (password, salt) => scryptSync(password, salt, 32).toString('hex');
const validPassword = p => typeof p === 'string' && p.length >= 8 && Buffer.byteLength(p) <= 256;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const OWNER = 'whdudwns33';
const pwaHead = `
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#4d6b1f">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="하루원내">
<script>if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{})</script>
`;
const pwa = {
  '/manifest.webmanifest': 'application/manifest+json',
  '/sw.js': 'text/javascript; charset=utf-8',
  '/offline.html': 'text/html; charset=utf-8',
  '/icon.svg': 'image/svg+xml',
  '/apple-touch-icon.png': 'image/png',
  '/icon-192.png': 'image/png',
  '/icon-512.png': 'image/png',
  '/icon-maskable-512.png': 'image/png',
};

export async function createStaffServer(config) {
  if (!/^https:\/\/[^/]+$/.test(config.backend) || !config.secret || !/^https:\/\/[^/]+$/.test(config.publicOrigin)) throw new Error('서버 주소·전용 키 설정이 필요합니다.');
  await mkdir(config.privateDir, { recursive: true });
  const db = new DatabaseSync(path.join(config.privateDir, 'accounts.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT NOT NULL,salt TEXT NOT NULL,hash TEXT NOT NULL,must_change INTEGER NOT NULL DEFAULT 1,revision INTEGER NOT NULL DEFAULT 1,failures INTEGER NOT NULL DEFAULT 0,locked_until INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS credentials(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL,kind TEXT NOT NULL,label TEXT NOT NULL,revision INTEGER NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS audit(time TEXT NOT NULL,user_id TEXT NOT NULL,action TEXT NOT NULL,status INTEGER NOT NULL); `);
  // 기존 계정·감사를 보존하는 추가 이관. 이전 범용 API 키는 재발급 전까지 폐기로 보관한다.
  const addColumns = (table, columns) => {
    const existing = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(x => x.name));
    for (const [name, type] of Object.entries(columns)) if (!existing.has(name)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    addColumns('users', { enabled: 'INTEGER NOT NULL DEFAULT 1', role: "TEXT NOT NULL DEFAULT 'haru-admin'" });
    addColumns('credentials', { id: 'TEXT', scopes: "TEXT NOT NULL DEFAULT ''", created_at: 'TEXT', issued_by: 'TEXT', revoked: 'INTEGER NOT NULL DEFAULT 0', revoked_at: 'TEXT', last_used: 'TEXT' });
    addColumns('audit', { target_user_id: 'TEXT', key_id: 'TEXT', channel: 'TEXT' });
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS credential_id ON credentials(id)');
    for (const row of db.prepare("SELECT hash,user_id FROM credentials WHERE kind='api' AND id IS NULL").all()) {
      const id = token(), now = new Date().toISOString();
      db.prepare('UPDATE credentials SET id=?,revoked=1,revoked_at=? WHERE hash=?').run(id, now, row.hash);
      db.prepare('INSERT INTO audit(time,user_id,action,status,target_user_id,key_id,channel) VALUES(?,?,?,?,?,?,?)').run(now, 'system', '이전 범용 키 폐기', 200, row.user_id, id, 'migration');
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); db.close(); throw e; }
  const audit = (id, action, status, target = id, keyId = null, channel = 'screen') => db.prepare('INSERT INTO audit(time,user_id,action,status,target_user_id,key_id,channel) VALUES(?,?,?,?,?,?,?)').run(new Date().toISOString(), id, action, status, target, keyId, channel);
  const transaction = fn => { db.exec('BEGIN IMMEDIATE'); try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const revoke = (row, actor, channel) => {
    if (row.revoked) return;
    db.prepare('UPDATE credentials SET revoked=1,revoked_at=? WHERE id=?').run(new Date().toISOString(), row.id);
    audit(actor, channel === 'cli' ? 'token_revoke' : '키 폐기', 200, row.user_id, row.id, channel);
  };
  const seed = (id, name, password) => {
    if (!(id === OWNER || /^wb[가-힣a-z0-9._-]{1,62}$/u.test(id)) || typeof name !== 'string' || !name.trim() || typeof password !== 'string' || password.length > 256) throw new Error('계정 입력을 확인해 주세요.');
    const salt = token();
    db.prepare('INSERT OR IGNORE INTO users(id,name,salt,hash) VALUES(?,?,?,?)').run(id, name, salt, hashPassword(password, salt));
  };
  const issue = (user, kind, label, duration, actor = user.id, channel = "screen") => {
    const value = (kind === 'api' ? 'hrs_' : '') + token(), expires = Date.now() + duration;
    const id = token();
    db.prepare("DELETE FROM credentials WHERE kind='session' AND expires<?").run(Date.now());
    db.prepare('INSERT INTO credentials(hash,user_id,kind,label,revision,expires,id,scopes,created_at,issued_by) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(digest(value), user.id, kind, label, user.revision, expires, id, kind === 'api' ? 'read' : '', new Date().toISOString(), actor);
    if (kind === 'api') audit(actor, channel === 'cli' ? 'token_create' : '키 발급', 200, user.id, id, channel);
    return { token: value, expires };
  };
  const identify = req => {
    const value = /^Bearer ((?:hrs_)?[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1];
    if (!value) fail(401, '로그인이 필요합니다.');
    const row = db.prepare('SELECT c.*,u.name,u.enabled,u.role,u.must_change,u.revision AS current_revision FROM credentials c JOIN users u ON u.id=c.user_id WHERE c.hash=? AND c.expires>? AND c.revoked=0').get(digest(value), Date.now());
    if (!row || row.revision !== row.current_revision || !row.enabled || row.role !== 'haru-admin') fail(401, '로그인이 만료됐습니다.');
    return { ...row, id: row.user_id, keyId: row.id };
  };
  const authorizeMcp = req => {
    const u = identify(req);
    if (u.kind !== 'api' || u.scopes !== 'read' || u.must_change) fail(403, '사용 가능한 읽기 전용 MCP 키가 필요합니다.');
    return u;
  };
  const localOnly = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    !['cf-connecting-ip', 'cf-ray', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].some(h => req.headers[h]) &&
    /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '');
  const body = async (req, limit = 8192) => {
    req.setTimeout(10000, () => req.destroy());
    let bytes = 0; const chunks = [];
    for await (const part of req) { bytes += part.length; if (bytes > limit) fail(413, '요청이 너무 큽니다.'); chunks.push(part); }
    try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'JSON 객체가 필요합니다.'); return value; }
    catch (e) { if (e.status) throw e; fail(400, 'JSON 형식을 확인해 주세요.'); }
  };
  const loginAttempts = new Map();
  const activeUser = id => db.prepare("SELECT * FROM users WHERE id=? AND enabled=1 AND role='haru-admin' AND must_change=0").get(id);
  const addReadKey = (owner, targetId, label, days, channel) => transaction(() => {
    if (owner !== OWNER || !activeUser(owner)) fail(403, '대표만 키를 관리할 수 있습니다.');
    if (typeof label !== 'string' || !label.trim() || label.length > 60 || !Number.isInteger(days) || days < 1 || days > 365) fail(400, '키 이름과 기간을 확인해 주세요.');
    const target = activeUser(targetId);
    if (!target) fail(400, '발급 가능한 계정이 아닙니다.');
    if (db.prepare("SELECT count(*) AS n FROM credentials WHERE user_id=? AND kind='api' AND revoked=0 AND expires>?").get(target.id, Date.now()).n >= 20) fail(400, '사용하지 않는 키를 먼저 폐기해 주세요.');
    return issue(target, 'api', label.trim(), days * 86400000, owner, channel);
  });
  const revokeReadKey = (owner, id, channel) => transaction(() => {
    if (owner !== OWNER || !activeUser(owner)) fail(403, '대표만 키를 관리할 수 있습니다.');
    const key = db.prepare("SELECT * FROM credentials WHERE id=? AND kind='api'").get(id);
    if (!key) fail(404, '키를 찾지 못했습니다.');
    revoke(key, owner, channel);
  });
  const handleMcp = createMcp({
    name: 'haru-staff', origins: [config.publicOrigin, 'http://localhost:' + config.port],
    authenticate: authorization => {
      try {
        const u = authorizeMcp({ headers: { authorization } });
        return { user: { id: u.id, authorization }, scope: 'read' };
      } catch { return null; }
    },
    tools: [{
      name: 'haru_status', scope: 'read', description: '하루 접속 상태와 직원 계정 수를 읽습니다.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: (_args, { user }) => {
        authorizeMcp({ headers: { authorization: user.authorization } });
        return { app: 'haru-staff', status: 'ok', access: 'read-only',
          usage: { staff_accounts: db.prepare("SELECT count(*) AS n FROM users WHERE enabled=1 AND role='haru-admin'").get().n } };
      },
    }],
  });
  const proxy = async (user, method, target, data) => {
    if (!['GET', 'POST', 'DELETE'].includes(method) || (data != null && (typeof data !== 'object' || Array.isArray(data)))) fail(400, '메서드·본문 형식을 확인해 주세요.');
    if (typeof target !== 'string' || !/^\/api\/haru\/admin\/[a-z/]+(?:\?[^#]*)?$/.test(target)) fail(403, '허용되지 않은 API 경로입니다.');
    const url = new URL(target, config.backend);
    if (url.origin !== config.backend || !allowedStaffRoute(method, url.pathname)) fail(403, '대비 앱 관리자 API만 사용할 수 있습니다.');
    const encoded = data == null ? undefined : JSON.stringify(data);
    if (encoded && Buffer.byteLength(encoded) > haruBodyLimit(url.pathname)) fail(413, '요청이 너무 큽니다.');
    const response = await (config.fetch || fetch)(url, { method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + config.secret, 'Content-Type': 'application/json' }, body: encoded });
    audit(user.id, method + ' ' + url.pathname, response.status);
    return { status: response.status, body: await response.json() };
  };
  const server = http.createServer(async (req, res) => {
    for (const [name, value] of Object.entries({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' })) res.setHeader(name, value);
    const send = (status, value, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' });
      res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
    };
    try {
      const host = req.headers.host || '';
      if (![new URL(config.publicOrigin).host, '127.0.0.1:' + config.port, 'localhost:' + config.port].includes(host)) fail(403, '등록되지 않은 주소입니다.');
      const url = new URL(req.url, config.publicOrigin), p = url.pathname, m = req.method;
      if (req.headers.origin && ![config.publicOrigin, 'http://127.0.0.1:' + config.port, 'http://localhost:' + config.port].includes(req.headers.origin)) fail(403, '다른 사이트의 요청은 허용하지 않습니다.');
      if (p === '/mcp' && m !== 'POST') {
        res.setHeader('Allow', 'POST');
        return send(405, { error: 'MCP는 POST 요청을 사용합니다.' });
      }
      if ((m === 'GET' || m === 'HEAD') && Object.hasOwn(pwa, p)) {
        return send(200, m === 'HEAD' ? '' : await readFile(path.join(ROOT, 'haru/pwa', p)), pwa[p]);
      }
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
        const u = db.prepare('SELECT * FROM users WHERE id=?').get(b.id);
        if (u?.locked_until > now) fail(429, '5분 후 다시 시도해 주세요.');
        const salt = u?.salt || '없는계정비교용고정소금';
        const actual = Buffer.from(hashPassword(b.password, salt), 'hex');
        const match = timingSafeEqual(actual, Buffer.from(u?.hash || '0'.repeat(64), 'hex'));
        if (!u || !match || !u.enabled || u.role !== 'haru-admin') {
          if (u) db.prepare('UPDATE users SET failures=failures+1,locked_until=CASE WHEN failures>=4 THEN ? ELSE 0 END WHERE id=?').run(now + 300000, u.id);
          audit(u?.id || 'unknown', '로그인 실패', 401); fail(401, '아이디·비밀번호가 맞지 않습니다.');
        }
        if (u.must_change && !localOnly(req)) fail(403, '최초 비밀번호 변경은 학원 서버 PC에서 진행해 주세요.');
        db.prepare('UPDATE users SET failures=0,locked_until=0 WHERE id=?').run(u.id);
        audit(u.id, '로그인', 200);
        return send(200, { ...issue(u, 'session', '웹 로그인', 12 * 3600000), mustChange: !!u.must_change, id: u.id, name: u.name, role: 'haru-admin', canManageKeys: u.id === OWNER });
      }
      if (p.startsWith('/api/') || p === '/mcp') {
        const u = p === '/mcp' ? authorizeMcp(req) : identify(req);
        // MCP 키는 화면 세션과 구분한다. 같은 키의 REST·계정·설정 우회도 금지한다.
        if (u.kind === 'api' && p !== '/mcp') fail(403, '연결 키는 MCP 상태 조회에만 사용할 수 있습니다.');
        if (u.must_change && (p !== '/api/haru/staff/password' || m !== 'POST' || !localOnly(req))) fail(403, '이 PC에서 먼저 비밀번호를 변경해 주세요.');
        if (p === '/api/haru/staff/password' && m === 'POST') {
          if (u.kind !== 'session') fail(403, '웹 로그인 후 변경해 주세요.');
          const b = await body(req);
          const record = db.prepare('SELECT * FROM users WHERE id=?').get(u.id);
          if (typeof b.currentPassword !== 'string' || Buffer.byteLength(b.currentPassword) > 256 || !validPassword(b.password)) fail(400, '새 비밀번호는 8자 이상 256바이트 이내로 입력해 주세요.');
          if (b.currentPassword === b.password || !timingSafeEqual(Buffer.from(hashPassword(b.currentPassword, record.salt), 'hex'), Buffer.from(record.hash, 'hex'))) fail(400, '현재 비밀번호와 새 비밀번호를 확인해 주세요.');
          const salt = token();
          transaction(() => {
            db.prepare('UPDATE users SET salt=?,hash=?,must_change=0,revision=revision+1 WHERE id=?').run(salt, hashPassword(b.password, salt), u.id);
            for (const key of db.prepare("SELECT * FROM credentials WHERE user_id=? AND kind='api' AND revoked=0").all(u.id)) revoke(key, u.id, 'password');
            db.prepare("DELETE FROM credentials WHERE user_id=? AND kind='session'").run(u.id);
            audit(u.id, '비밀번호 변경·모든 키 폐기', 200);
          });
          return send(200, { ok: true, message: '변경했습니다. 새 비밀번호로 다시 로그인해 주세요.' });
        }
        if (p === '/api/haru/staff/logout' && m === 'POST') {
          db.prepare('DELETE FROM credentials WHERE hash=?').run(u.hash); return send(200, { ok: true });
        }
        if (p === '/api/haru/staff/me' && m === 'GET') return send(200, { id: u.id, name: u.name, role: 'haru-admin', kind: u.kind, mustChange: !!u.must_change, canManageKeys: u.id === OWNER });
        if (p === '/api/haru/staff/keys') {
          if (u.kind !== 'session' || u.id !== OWNER) fail(403, '대표만 화면에서 키를 관리할 수 있습니다.');
          if (m === 'GET') return send(200, {
            keys: db.prepare("SELECT id,user_id,label,expires,created_at,issued_by,revoked,revoked_at,scopes FROM credentials WHERE kind='api' ORDER BY rowid DESC").all(),
            users: db.prepare("SELECT id,name FROM users WHERE enabled=1 AND role='haru-admin' AND must_change=0 ORDER BY id").all()
          });
          const b = await body(req);
          if (m === 'POST' && typeof b.user_id === 'string') {
            return send(200, addReadKey(u.id, b.user_id, b.label, 90, 'screen'));
          }
          if (m === 'POST') fail(400, '대상 계정을 선택해 주세요.');
          if (m === 'DELETE' && typeof b.id === 'string') {
            revokeReadKey(u.id, b.id, 'screen');
            return send(200, { ok: true });
          }
          fail(405, '허용되지 않은 요청입니다.');
        }
        if (p === '/mcp') {
          if (config.mcpDisabled === true) fail(503, 'MCP 상태 조회를 중단했습니다.');
          if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
            res.setHeader('Connection', 'close');
            fail(413, '요청이 너무 큽니다.');
          }
          const b = await body(req, MAX_BODY_BYTES);
          if ('id' in b && !Number.isSafeInteger(b.id)) fail(400, 'MCP 요청 번호를 확인해 주세요.');
          const params = b.params, metadata = params?._meta;
          if (metadata !== undefined) delete params._meta;
          const args = params && Object.hasOwn(params, 'arguments') ? params.arguments : {};
          if ((metadata !== undefined && (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))) ||
              (b.method === 'tools/call' && (
                !params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(k => !['name', 'arguments'].includes(k)) ||
                !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length
              ))) {
            return send(200, { jsonrpc: '2.0', id: b.id ?? null, error: { code: -32602, message: 'invalid_params' } });
          }
          const result = await handleMcp({ method: m, headers: req.headers, body: JSON.stringify(b) });
          transaction(() => {
            db.prepare('UPDATE credentials SET last_used=? WHERE id=?').run(new Date().toISOString(), u.keyId);
            audit(u.id, 'MCP 요청', result.status, u.id, u.keyId, 'mcp');
          });
          res.writeHead(result.status, result.headers);
          return res.end(result.body);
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
      else if (p.startsWith('/haru/')) { res.writeHead(302, { Location: 'https://wb-reading.whdudwns33.workers.dev' + p + url.search }); return res.end(); }
      else fail(404, '없는 주소입니다.');
      const full = path.resolve(ROOT, file);
      if (!full.startsWith(ROOT + path.sep)) fail(403, '허용되지 않은 파일입니다.');
      let content;
      try { content = await readFile(full); } catch { fail(404, '파일이 없습니다.'); }
      if (p === '/admin/haru-admin.html') {
        content = content.toString().replace("function renderLogin(msg){", "function renderLogin(msg){location.replace('/haru/staff/');return;");
        content = content.replace("$('#btnLogout').onclick=()=>{", "$('#btnLogout').onclick=async()=>{await fetch('/api/haru/staff/logout',{method:'POST',headers:{Authorization:'Bearer '+TOKEN}}).catch(()=>{});");
        content = content.replace('<main', '<p style="margin:12px 20px"><a href="/haru/staff/">개인 계정 · API/MCP 설정</a></p><main');
      }
      if (file.startsWith('haru/v2/') && file.endsWith('.html')) content = content.toString().replace('</nav>', '<a href="/haru/staff/">교사·관리자 로그인</a></nav>');
      if (file.endsWith('.html')) {
        content = content.toString().replace(/<link rel="icon"[^>]*>/i, '').replace('</head>', pwaHead + '</head>');
      }
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };
      return send(200, m === 'HEAD' ? '' : content, types[path.extname(file)]);
    } catch (e) {
      if (e.status === 401 && req.url?.split('?')[0] === '/mcp') res.setHeader('WWW-Authenticate', 'Bearer realm="haru-staff"');
      send(e.status || 502, { error: e.status ? e.message : '서버 연결을 확인해 주세요.' }); }
  });
  server.requestTimeout = 35000;
  server.headersTimeout = 10000;
  return { server, db, seed, addReadKey, revokeReadKey };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configPath = process.env.WB_HARU_CONFIG;
  if (!configPath) throw new Error('WB_HARU_CONFIG에 비공개 설정 경로를 지정해 주세요.');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const [command, owner, labelOrId, days] = process.argv.slice(2);
  const manageKey = command === 'add-key' || command === 'revoke-key';
  if (manageKey) await access(path.join(config.privateDir, 'accounts.sqlite'));
  const app = await createStaffServer(config);
  if (manageKey) {
    try {
      if (command === 'add-key') console.log(app.addReadKey(owner, owner, labelOrId, days === undefined ? 90 : Number(days), 'cli').token);
      else app.revokeReadKey(owner, labelOrId, 'cli');
    } catch { console.error('대표 계정과 키 설정을 확인해 주세요.'); process.exitCode = 1; }
    finally { app.db.close(); }
  } else if (process.argv.includes('--seed')) {
    const users = JSON.parse(await readFile(process.env.WB_HARU_SEED, 'utf8'));
    users.forEach(u => app.seed(u.id, u.name, u.password));
    app.db.close(); console.log('개인 계정 준비 완료(기존 계정 유지).');
  } else {
    app.server.listen(config.port, '127.0.0.1', () => console.log('대비 앱 접속 서버 준비: 127.0.0.1:' + config.port));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.server.close(() => { app.db.close(); process.exit(0); }));
  }
}
