import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { digest, handleTaskDirector, hashPassword, taskDirectorSession, TASK_ADMIN_PATHS } from './task-director.js';
import { deriveStaffPinHash } from './staff-work-login.js';
import worker from './worker.js';
import { paperTeacherIsCurrent, verifyPaperTeacher } from './paper-teacher-auth.mjs';
class D1 {
  constructor(){this.db=new DatabaseSync(':memory:');for(const file of ['089_task_director.sql','090_task_manager_accounts.sql'])this.db.exec(readFileSync(new URL('./migrations/'+file,import.meta.url),'utf8'));}
  prepare(sql){const db=this.db; let args=[];return {bind(...values){args=values;return this;},first(){return db.prepare(sql).get(...args)||null;},all(){return {results:db.prepare(sql).all(...args)};},run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}};}
}
async function fixture(){const DB=new D1(); DB.db.prepare('INSERT INTO task_director_account(id,login_id,salt,password_hash) VALUES(1,?,?,?)').run('director','salt',await hashPassword('initial-test','salt'));return {DB,ALLOW_ORIGIN:'https://pages.example'};}
async function post(env,body,token='',path='/task-account',origin=''){
  const response=await handleTaskDirector(new Request('https://worker.example'+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,...(origin?{Origin:origin}:{})},body:JSON.stringify(body)}),env,async request=>new Response(JSON.stringify({ok:true,body:await request.json(),path:new URL(request.url).pathname})));
  return {status:response.status,body:await response.json()};
}
test('initial password gate, password rotation, API keys, revocation, isolation and MCP',async()=>{
  const env=await fixture();
  const login=await post(env,{action:'login',loginId:'director',password:'initial-test'});
  assert.equal(login.body.mustChange,true); const initial=login.body.token;
  assert.equal(await taskDirectorSession(env,initial),null);
  assert.equal((await post(env,{action:'issue_key',label:'test'},initial)).status,403);
  assert.equal((await post(env,{path:'/sync',body:{}},initial,'/task-api')).status,401);
  assert.equal((await post(env,{action:'password',currentPassword:'initial-test',password:'new-test-password'},initial)).status,200);
  assert.equal(await taskDirectorSession(env,initial,true),null);
  assert.equal((await post(env,{action:'login',loginId:'director',password:'initial-test'})).status,401);
  const next=await post(env,{action:'login',loginId:'DIRECTOR',password:'new-test-password'}), token=next.body.token;
  assert.equal(next.body.mustChange,false);
  const issued=await post(env,{action:'issue_key',label:'automation'},token), key=issued.body.token;
  assert.equal((await post(env,{action:'keys'},key)).status,403);
  const forwarded=await post(env,{path:'/sync',body:{app:'consult',auth:{mode:'admin',secret:'bad'},changes:[]}},key,'/task-api');
  assert.equal(forwarded.body.body.app,'task'); assert.equal(forwarded.body.body.auth.mode,'task_director');
  assert.equal((await post(env,{path:'https://evil.example',body:{}},key,'/task-api')).status,400);
  assert.equal((await post(env,{path:'/consult-result',body:{}},key,'/task-api')).status,400);
  assert.equal((await post(env,{action:'keys'},token,'/task-account','https://evil.example')).status,403);
  const tools=await post(env,{jsonrpc:'2.0',id:1,method:'tools/list'},key,'/task-mcp');
  assert.equal(tools.body.result.tools[0].annotations.destructiveHint,true);
  const call=await post(env,{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'task_admin_request',arguments:{path:'/sync',body:{}}}},key,'/task-mcp');
  assert.equal(call.body.result.isError,false);
  const list=await post(env,{action:'keys'},token);
  assert.equal(list.body.keys.length,1); assert.ok(!JSON.stringify(list.body).includes(key));
  await post(env,{action:'revoke_key',tokenHash:list.body.keys[0].token_hash},token);
  assert.equal((await post(env,{path:'/sync',body:{}},key,'/task-api')).status,401);
  await post(env,{action:'logout'},token); assert.equal(await taskDirectorSession(env,token),null);
});
test('login throttles each account password; unknown names do not lock another account',async()=>{
  const env=await fixture();
  for(let i=0;i<5;i++) assert.equal((await post(env,{action:'login',loginId:'wrong',password:'initial-test'})).status,401);
  assert.equal((await post(env,{action:'login',loginId:'director',password:'initial-test'})).status,200);
  for(let i=0;i<5;i++) assert.equal((await post(env,{action:'login',loginId:'director',password:'wrong-password'})).status,401);
  assert.equal((await post(env,{action:'login',loginId:'director',password:'initial-test'})).status,429);
  assert.equal(await taskDirectorSession(env,'bad'),null);
  assert.equal((await post(env,[], '', '/task-api')).status,400);
  assert.ok(TASK_ADMIN_PATHS.has('/roster'));
});
test('real Worker routes accept director sessions and keep consult and initial access blocked',async()=>{
  const env=await fixture();
  env.ALLOW_ORIGIN += ',https://worker.example';
  env.DB.db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  const token=(await post(env,{action:'login',loginId:'director',password:'initial-test'})).body.token;
  const request=(path,body)=>new Request('https://worker.example'+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://worker.example'},body:JSON.stringify(body)});
  let response=await worker.fetch(request('/sync',{app:'task',auth:{mode:'task_director',token},since:0,changes:[]}),env);
  assert.equal(response.status,401);
  await post(env,{action:'password',currentPassword:'initial-test',password:'new-test-password'},token);
  const next=(await post(env,{action:'login',loginId:'director',password:'new-test-password'})).body.token;
  response=await worker.fetch(request('/sync',{app:'task',auth:{mode:'task_director',token:next},since:0,changes:[]}),env);
  const payload=await response.json();
  assert.equal(response.status,200,JSON.stringify(payload)); assert.equal(payload.authRole,'admin');
  response=await worker.fetch(request('/sync',{app:'consult',auth:{mode:'task_director',token:next},since:0,changes:[]}),env);
  assert.equal(response.status,401);
});
test('task assets allow local scripts while parent asset policy stays unchanged',async()=>{
  const env={ASSETS:{fetch:async()=>new Response('asset',{headers:{'Content-Security-Policy':"default-src 'self'; script-src 'unsafe-inline'"}})}};
  const task=await worker.fetch(new Request('https://worker.example/task/'),env);
  assert.match(task.headers.get('Content-Security-Policy'),/script-src 'self' 'unsafe-inline'/);
  const parent=await worker.fetch(new Request('https://worker.example/'),env);
  assert.equal(parent.headers.get('Content-Security-Policy'),"default-src 'self'; script-src 'unsafe-inline'");
});
test('manager exclusion preserves three personal links and other managers, including clock-in', async t => {
  const env = await fixture();
  const db = env.DB.db;
  t.after(() => db.close());
  env.ALLOW_ORIGIN = 'https://worker.example';
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const now = Date.now();
  const target = 'synthetic-offboard';
  const others = ['synthetic-manager-a', 'synthetic-manager-b', 'synthetic-manager-c'];
  const workManager = others[2];
  env.TASK_MANAGER_STAFF_IDS = [target, others[0]].join(',');
  env.TASK_MANAGER_STAFF_IDS_CONFIG = [target, ...others.slice(1)].join(',');
  env.TASK_WORK_LOGIN_MANAGER_IDS_CONFIG = workManager;
  env.WB_STAFF_WORK_LOGIN_ENABLED = 'true';
  env.WB_STAFF_PIN_PEPPER = 'synthetic-fixture-pepper-only-0123456789';
  const password = 'fixture-password';
  const passwordHash = await hashPassword(password, 'fixture-salt');
  for (const id of [target, ...others]) {
    db.prepare("INSERT INTO staff VALUES('task',?,?,?,?,?)")
      .run(id, id, JSON.stringify({id, name:'합성 직원', manager:true}), now, now);
    db.prepare('INSERT INTO task_manager_accounts(staff_id,login_id,salt,password_hash,must_change) VALUES(?,?,?,?,0)')
      .run(id, id, 'fixture-salt', passwordHash);
  }
  const person = async (id, device) => {
    const token = 'synthetic-device-' + device;
    db.prepare("INSERT INTO tokens VALUES('task',?,?,?,0)").run('sha256:' + await digest(token), id, now);
    return {mode:'person', id, token};
  };
  const devices = [];
  for (const device of ['one', 'two', 'three']) devices.push(await person(target, device));
  const otherDevices = [];
  for (const [index, id] of others.entries()) otherDevices.push(await person(id, 'manager-' + index));
  const pin = '4187';
  const salt = 'ab'.repeat(16);
  const pinHash = await deriveStaffPinHash(pin, salt, env.WB_STAFF_PIN_PEPPER);
  db.prepare("INSERT INTO staff_private_profiles(app,staff_id,login_enabled,updated_at) VALUES('task',?,0,?)").run(target, now);
  db.prepare("INSERT INTO staff_private_profiles(app,staff_id,login_enabled,pin_salt,pin_hash,updated_at) VALUES('task',?,1,?,?,?)")
    .run(workManager, salt, pinHash, now);
  const addTask = (id, owner, repeat) => db.prepare("INSERT INTO tasks VALUES('task',?,?,?,?,?)")
    .run(id, owner, JSON.stringify({id, owner, staffId:owner, title:'합성 업무', repeat}), now, now);
  for (let i = 0; i < 56; i++) addTask('once-' + i, target, 'once');
  for (let i = 0; i < 13; i++) addTask('repeat-' + i, target, 'days');
  addTask('other-task', others[0], 'once');
  const directorToken = 'a'.repeat(64);
  const apiToken = 'b'.repeat(64);
  for (const [kind, token] of [['session', directorToken], ['api', apiToken]]) {
    db.prepare('INSERT INTO task_director_sessions VALUES(?,?,?,1,?,0,?)')
      .run(await digest(token), kind, '합성', now + 60000, target);
  }
  const inspectionToken = 'c'.repeat(64);
  db.prepare("INSERT INTO manager_inspection_sessions VALUES('task',?,?,?,?,?,?,0)")
    .run(await digest(inspectionToken), target, target, 'synthetic', now, now + 60000);
  const inspection = {mode:'manager_inspection', managerId:target, token:inspectionToken};
  const call = (path, payload, token = '') => worker.fetch(new Request('https://worker.example' + path, {
    method:'POST', headers:{'Content-Type':'application/json', Origin:'https://worker.example', ...(token ? {Authorization:'Bearer ' + token} : {})},
    body:JSON.stringify({app:'task', ...payload})
  }), env, {});
  const pull = auth => call('/sync', {auth, since:0, changes:[]});
  const staffAdmin = auth => call('/staff-profile', {auth, action:'list'});
  const directorApi = () => call('/task-api', {path:'/staff-profile', body:{action:'list'}}, apiToken);
  const recipients = async () => {
    const response = await call('/teacher-live-request', {auth:devices[0], action:'recipients'});
    assert.equal(response.status, 200);
    return (await response.json()).recipientAdminIds;
  };
  const verifyScope = async (response, admin) => {
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.authRole, admin ? 'manager' : 'staff');
    const tasks = data.changes.filter(row => row.table === 'tasks');
    assert.equal(tasks.filter(row => row.owner === target && row.data.repeat === 'once').length, 56);
    assert.equal(tasks.filter(row => row.owner === target && row.data.repeat === 'days').length, 13);
    assert.equal(tasks.length, admin ? 70 : 69);
  };

  for (const auth of devices) await verifyScope(await pull(auth), true);
  assert.equal((await staffAdmin(devices[0])).status, 200);
  assert.equal((await directorApi()).status, 200);
  assert.equal((await call('/task-account', {action:'keys'}, directorToken)).status, 200);
  assert.equal((await pull(inspection)).status, 200);
  assert.equal((await recipients()).includes(target), true);

  // 공개 설정에서는 빠졌어도 비밀 목록에 남아 있는 상황을 재현한다.
  env.TASK_MANAGER_STAFF_IDS_CONFIG = others.slice(1).join(',');
  env.TASK_MANAGER_STAFF_IDS_EXCLUDE_CONFIG = ' , ' + target + ' , ';
  for (const auth of devices) {
    await verifyScope(await pull(auth), false);
    assert.equal((await staffAdmin(auth)).status, 403);
  }
  assert.equal((await directorApi()).status, 401);
  assert.equal((await call('/task-account', {action:'keys'}, directorToken)).status, 401);
  assert.equal((await call('/task-account', {action:'login', loginId:target, password})).status, 401);
  assert.equal((await pull(inspection)).status, 401);
  assert.deepEqual(await recipients(), ['director', ...others]);
  for (const auth of otherDevices.slice(0, 2)) {
    await verifyScope(await pull(auth), true);
    assert.equal((await staffAdmin(auth)).status, 200);
  }
  const workAuth = otherDevices[2];
  assert.equal((await pull(workAuth)).status, 409);
  const work = await call('/staff-work-session', {auth:workAuth, action:'login', pin});
  assert.equal(work.status, 200);
  const {workSession} = await work.json();
  const clockedIn = {...workAuth, workSession};
  await verifyScope(await pull(clockedIn), true);
  assert.equal((await staffAdmin(clockedIn)).status, 200);
  assert.equal((await call('/staff-work-session', {auth:clockedIn, action:'logout'})).status, 200);
  assert.equal((await pull(workAuth)).status, 409);
  assert.equal(db.prepare("SELECT count(*) AS count FROM tokens WHERE app='task' AND staff_id=? AND revoked=0").get(target).count, 3);
});
test('paper login reuses a designated Task manager password without issuing a Task session', async()=>{
  const env=await fixture();env.DB.db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  const db=env.DB.db;
  env.TASK_MANAGER_STAFF_IDS_CONFIG='manager-a'; env.WB_KO_PAPER_TEACHER_IDS='manager-a';
  db.prepare("INSERT INTO staff(app,id,owner,data,updated_at,srv_at) VALUES('task','manager-a','manager-a',?,1,1)").run(JSON.stringify({name:'합성관리자'}));
  db.prepare('INSERT INTO task_manager_accounts(staff_id,login_id,salt,password_hash) VALUES(?,?,?,?)').run('manager-a','wb합성관리자','salt',await hashPassword('initial-test','salt'));
  assert.equal((await verifyPaperTeacher(env,'wb합성관리자','initial-test')).status,403);
  db.prepare('UPDATE task_manager_accounts SET must_change=0 WHERE staff_id=?').run('manager-a');
  const identity=await verifyPaperTeacher(env,'wb합성관리자','initial-test');
  assert.equal(identity.status,200);
  assert.equal(identity.kind,'manager');
  assert.equal(await paperTeacherIsCurrent(env,identity),true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_director_sessions').get().n,0);
  db.prepare('UPDATE task_manager_accounts SET revision=revision+1 WHERE staff_id=?').run('manager-a');
  assert.equal(await paperTeacherIsCurrent(env,identity),false);
  db.close();
});
test('manager accounts require active configured staff, isolate passwords/keys, and keep API attribution',async()=>{
  const env=await fixture();env.DB.db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  env.ALLOW_ORIGIN+=',https://worker.example';env.TASK_MANAGER_STAFF_IDS_CONFIG='manager-a,manager-b';
  for(const id of ['manager-a','manager-b','ordinary']){
    env.DB.db.prepare("INSERT INTO staff(app,id,owner,data,updated_at,srv_at) VALUES('task',?,?,?,?,?)").run(id,id,JSON.stringify({id,owner:id,name:'가상'+id,deleted:false}),1,1);
    env.DB.db.prepare('INSERT INTO task_manager_accounts(staff_id,login_id,salt,password_hash) VALUES(?,?,?,?)').run(id,'wb'+id,'salt',await hashPassword('initial-test','salt'));
  }
  assert.equal((await post(env,{action:'login',loginId:'wbordinary',password:'initial-test'})).status,401);
  async function changeAndLogin(id){const first=await post(env,{action:'login',loginId:'wb'+id,password:'initial-test'});assert.equal(first.body.authRole,'manager');assert.equal(first.body.mustChange,true);assert.equal((await post(env,{action:'issue_key',label:'blocked'},first.body.token)).status,403);await post(env,{action:'password',currentPassword:'initial-test',password:'changed-password'},first.body.token);return (await post(env,{action:'login',loginId:'wb'+id,password:'changed-password'})).body.token;}
  const a=await changeAndLogin('manager-a'),b=await changeAndLogin('manager-b');
  const aKey=(await post(env,{action:'issue_key',label:'A'},a)).body.token;
  const bKey=(await post(env,{action:'issue_key',label:'B'},b)).body.token;
  const aKeys=(await post(env,{action:'keys'},a)).body.keys;
  assert.equal(aKeys.length,1);assert.equal(aKeys[0].label,'A');
  await post(env,{action:'revoke_key',tokenHash:aKeys[0].token_hash},b);
  assert.ok(await taskDirectorSession(env,aKey));
  const response=await worker.fetch(new Request('https://worker.example/task-api',{method:'POST',headers:{Authorization:'Bearer '+aKey,'Content-Type':'application/json'},body:JSON.stringify({path:'/sync',body:{since:0,changes:[]}})}),env);
  const payload=await response.json();assert.equal(response.status,200,JSON.stringify(payload));assert.equal(payload.authRole,'manager');
  const rootInitial=(await post(env,{action:'login',loginId:'director',password:'initial-test'})).body.token;
  await post(env,{action:'password',currentPassword:'initial-test',password:'root-changed-password'},rootInitial);
  assert.ok(await taskDirectorSession(env,aKey));assert.ok(await taskDirectorSession(env,bKey));
  await post(env,{action:'password',currentPassword:'changed-password',password:'rotated-password'},a);
  assert.equal(await taskDirectorSession(env,aKey),null);assert.ok(await taskDirectorSession(env,bKey));
  env.TASK_MANAGER_STAFF_IDS_CONFIG='manager-a';assert.equal(await taskDirectorSession(env,bKey),null);
  env.TASK_MANAGER_STAFF_IDS_CONFIG='manager-a,manager-b';
  env.DB.db.prepare("UPDATE task_manager_accounts SET active=0 WHERE staff_id='manager-b'").run();assert.equal(await taskDirectorSession(env,bKey),null);
  env.DB.db.prepare("UPDATE task_manager_accounts SET active=1 WHERE staff_id='manager-b'").run();
  env.DB.db.prepare("UPDATE staff SET data=? WHERE id='manager-b'").run(JSON.stringify({name:'가상',deleted:true}));
  assert.equal(await taskDirectorSession(env,bKey),null);
});
