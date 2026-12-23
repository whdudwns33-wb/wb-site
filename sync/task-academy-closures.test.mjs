import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleTaskAcademyClosures } from './task-academy-closures.js';

test('admin date exception is idempotent and leaves attendance and the next day intact', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./migrations/098_task_academy_closures.sql',import.meta.url),'utf8'));
  db.exec("CREATE TABLE checks(day TEXT, att TEXT); INSERT INTO checks VALUES('2026-12-25','P'),('2026-12-26','P')");
  const env = {DB:{prepare(sql) {return {bind(...args) {return {run:()=>db.prepare(sql).run(...args)}},
    all:()=>({results:db.prepare(sql).all()})}}}};
  const manager = {scope:'all',id:'fixture-manager'}, staff = {scope:'own',id:'fixture-staff'};
  const call = (body, auth, app='task') => handleTaskAcademyClosures(env,app,body,'',auth,(body,status)=>({body,status}));
  const body={action:'set',day:'2026-12-25',closed:true};
  assert.equal((await call(body,staff)).status,403);
  assert.equal((await call(body,manager,'consult')).status,403);
  assert.equal((await call({action:'list'},null)).status,403);
  assert.equal((await call({...body,day:'2026-02-30'},manager)).status,400);
  assert.equal((await call(body,manager)).status,200);
  assert.equal((await call(body,manager)).status,200);
  assert.deepEqual((await call({action:'list'},staff)).body.days,['2026-12-25']);
  assert.equal(db.prepare('SELECT count(*) n FROM checks WHERE att=?').get('P').n,2);
  await call({...body,closed:false},manager);
  assert.deepEqual((await call({action:'list'},staff)).body.days,[]);
  db.close();
});

test('official seed keeps Dec 26 and every Sunday open', () => {
  const db = new DatabaseSync(':memory:');
  for (const file of ['098_task_academy_closures.sql','099_task_public_holiday_dates.sql']) {
    db.exec(readFileSync(new URL('./migrations/'+file,import.meta.url),'utf8'));
  }
  const days = db.prepare('SELECT day FROM task_academy_closures WHERE closed=1 ORDER BY day').all().map(row=>row.day);
  assert.equal(days.length,21);
  assert.equal(days[0],'2026-12-25');
  assert.ok(!days.includes('2026-12-26'));
  assert.ok(days.every(day=>new Date(day).getUTCDay()!==0));
  db.close();
});
