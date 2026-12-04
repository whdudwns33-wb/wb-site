import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createPaperTeacherSessions, PAPER_TEACHER_SESSION_PATH } from './naesin-ko-teacher-session.mjs';
import worker from './worker.mjs';

const origin = 'https://reading.test';
const catalog = '/api/naesin-ko/admin/papers/catalog';
const studentsPath = '/api/naesin-ko/admin/papers/students';

test('Task teacher cookie has exam-only authority, rechecks revocation and supports server-side logout', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const sessions = createPaperTeacherSessions((statement, ...args) => db.prepare(statement).all(...args));
    const rows = {
      'student:eligible': { name: '합성 학생', grade: '중2', cls: '중등', apps: ['naesin-ko'], phone: 'fixture-contact' },
      'student:other': { name: '다른 앱', apps: ['naesin'] },
      'student:left': { name: '퇴원 학생', active: false, apps: ['naesin-ko'] },
    };
    const identity = {status:200,staffId:'teacher-fixture',revision:7,kind:'teacher',name:'합성 강사'};
    let active = true;
    let verifies = 0;
    const env = {
      DB: { get: async key => rows[key] || null, list: async () => ({ list_complete: true, keys: Object.keys(rows).map(name => ({name})) }) },
      NAESIN_KO_PAPERS: { idFromName: name => name, get: name => ({ fetch: async (_url, options) => {
        assert.equal(name, 'wb-naesin-ko-teacher-sessions');
        const {action,args} = JSON.parse(options.body);
        return Response.json(sessions(action,args));
      } }) },
      TASK_PAPER_AUTH: {
        verify: async (id, password) => {
          verifies++;
          return id === 'wb합성강사' && password === '4826' ? identity : {status:401};
        },
        isCurrent: async record => active && record.staffId === identity.staffId && record.revision === identity.revision,
      },
    };
    const call = (path, { cookie, body, from = origin } = {}) => worker.fetch(new Request(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...(cookie ? {Cookie: cookie} : {}), ...(body ? { Origin: from, 'Content-Type': 'application/json' } : {}) },
      ...(body ? {body: JSON.stringify(body)} : {}),
    }), env);
    const credentials = { body: { id: 'wb합성강사', password: '4826' } };
    assert.equal((await call(catalog)).status,401);
    assert.equal((await call(PAPER_TEACHER_SESSION_PATH,{...credentials,from:'https://other.test'})).status,403);
    assert.equal(verifies,0);
    const login = await call(PAPER_TEACHER_SESSION_PATH,credentials);
    assert.equal(login.status,200);
    const setCookie = login.headers.get('set-cookie');
    assert.match(setCookie,/^__Host-wb-ko-teacher=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict/);
    const cookie = setCookie.split(';')[0];
    assert.notEqual(db.prepare('SELECT key FROM staff_sessions').get().key,cookie.split('=')[1]);
    assert.deepEqual(await (await call(PAPER_TEACHER_SESSION_PATH,{cookie})).json(),{enabled:true,name:'합성 강사'});
    assert.equal((await call(catalog,{cookie})).status,200);
    assert.deepEqual(await (await call(studentsPath,{cookie})).json(),{students:[{code:'eligible',name:'합성 학생',grade:'중2',cls:'중등'}]});
    for (const path of ['/api/admin/overview','/api/naesin-ko/admin/overview','/api/naesin-ko/papers','/api/naesin/admin/overview']) {
      assert.equal((await call(path,{cookie})).status,401,path);
    }
    assert.equal((await call('/api/token/refresh',{cookie,body:{}})).status,401);
    assert.equal((await call('/api/naesin-ko/admin/papers/assign',{cookie,body:{},from:'https://other.test'})).status,403);
    active=false;
    assert.equal((await call(catalog,{cookie})).status,401);
    active=true;
    const logout = await call(PAPER_TEACHER_SESSION_PATH,{cookie,body:{action:'logout'}});
    assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
    assert.equal((await call(catalog,{cookie})).status,401);
    for (let attempt=0;attempt<14;attempt++) {
      assert.equal((await call(PAPER_TEACHER_SESSION_PATH,{body:{id:'wb합성강사',password:'1957'}})).status,401);
    }
    assert.equal((await call(PAPER_TEACHER_SESSION_PATH,credentials)).status,429);
    assert.equal(verifies,15);
  } finally { db.close(); }
});
