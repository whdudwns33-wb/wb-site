import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import worker from './worker.js';
import {routineWeek} from './routine-week.js';

const key = 'wbt_rt_'+'q'.repeat(43);
const url='https://example.invalid/api/routine/week';
const now=Date.parse('2026-12-16T01:00:00Z');
const headers={Authorization:'Bearer '+key};
const env={TASK_ROUTINE_READ_SECRET:key,TASK_ROUTINE_STAFF_IDS:'["a","b","off"]'};
test('별도 읽기 키, 브라우저·쓰기·임의 조건 금지',async()=>{
  for(const [req,status] of [[new Request(url),401],[new Request(url,{method:'POST',headers}),405],
    [new Request(url,{headers:{...headers,Origin:'https://example.invalid'}}),403],
    [new Request(url+'?user=a',{headers}),403]]) {
    assert.equal((await worker.fetch(req,env)).status,status);
  }
});
test('실제 스키마의 합성 선생님·수업 → 시간 구간만',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  const DB={prepare(sql){
    assert.match(sql,/^SELECT /);
    return {bind:(...args)=>()=>({success:true,results:db.prepare(sql).all(...args)})};
  },batch:items=>items.map(run=>run())};
  for(const id of ['a','b','off','unlisted']) {
    db.prepare('INSERT INTO staff VALUES(?,?,?,?,1,1)').run('task',id,id,JSON.stringify({active:id!=='off'}));
    const row={id,staffId:id,title:'[수업] synthetic',studentName:'private',scheduleSlots:[
      {days:[2,3,4,5],startTime:'16:30',endTime:'18:00'}],deleted:id==='b'};
    db.prepare('INSERT INTO tasks VALUES(?,?,?,?,1,1)').run('task',id,id,JSON.stringify(row));
  }
  const response=await routineWeek(new Request(url,{headers}),{...env,DB},now);
  assert.equal(response.status,200);
  const data=await response.json();
  assert.deepEqual(data.teachers,[{staffId:'a',complete:true,ranges:[15,16,17,18].map(n=>({
    date:'2026-12-'+n,startMinute:990,endMinute:1080}))},{staffId:'b',complete:true,ranges:[]},
    {staffId:'off',complete:false}]);
  assert.equal(JSON.stringify(data).includes('private'),false);
  const change = async update => {
    const row = {id:'b',staffId:'b',title:'[수업] 합성',...update};
    db.prepare("UPDATE tasks SET data=? WHERE id='b'").run(JSON.stringify(row));
    const response = await routineWeek(new Request(url,{headers}),{...env,DB},now);
    const result = await response.json();
    assert.deepEqual(result.teachers[0],data.teachers[0]);
    return result.teachers[1];
  };
  const consult = await change({title:'[컨설팅] 합성',scheduleSlots:[{days:[3],startTime:'10:00',endTime:'11:00'}]});
  assert.deepEqual(consult.ranges,[{date:'2026-12-16',startMinute:600,endMinute:660}]);
  const legacy = await change({repeat:'days',days:[3],time:'10:00'});
  assert.deepEqual(legacy,{staffId:'b',complete:false});
  const weekend = {weekendAttendanceMode:'flexible',weekendAllowedDays:[6],weekendFlexibleFrom:'2026-11-01'};
  for (const endTime of ['invalid','09:00','10:00','11:00']) {
    const result = await change({...weekend,weekendPlans:[{date:'2026-12-19',startTime:'10:00',endTime}]});
    if (endTime==='11:00') assert.deepEqual(result.ranges,[{date:'2026-12-19',startMinute:600,endMinute:660}]);
    else assert.deepEqual(result,{staffId:'b',complete:false});
  }
  db.close();
});
test('학원 휴강일만 빼고 정상일·보강·일요일은 그대로',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  const DB={prepare(sql){
    assert.match(sql,/^SELECT /);
    return {bind:(...args)=>()=>({success:true,results:db.prepare(sql).all(...args)})};
  },batch:items=>items.map(run=>run())};
  db.prepare('INSERT INTO staff VALUES(?,?,?,?,1,1)').run('task','a','a','{}');
  const add=row=>db.prepare('INSERT INTO tasks VALUES(?,?,?,?,1,1)').run('task',row.id,'a',JSON.stringify({staffId:'a',studentId:'s',...row}));
  add({id:'r',title:'[수업] 합성',scheduleSlots:[{days:[0,1,2,3,4,5],startTime:'16:30',endTime:'18:00'}]});
  add({id:'m',title:'[수업] 합성 보강',makeupCaseId:'c1',lessonInstanceType:'makeup'});
  db.prepare(`INSERT INTO makeup_cases(app,case_id,student_id,source_task_id,source_date,source_teacher_id,consumption_group_id,
    status,revision,confirmed_start_at,confirmed_end_at,confirmed_staff_id,history,created_at,updated_at)
    VALUES('task','c1','s','r','2026-12-25','a','g1','confirmed',1,'2026-12-26T10:00:00+09:00','2026-12-26T11:00:00+09:00','a','[]',1,1)`).run();
  const close=db.prepare('INSERT INTO task_academy_closures VALUES(?,?,1,?)');
  close.run('2026-12-25',1,'synthetic'); close.run('2026-12-24',0,'synthetic'); close.run('2026-12-18',1,'synthetic');
  const response=await routineWeek(new Request(url,{headers}),{...env,TASK_ROUTINE_STAFF_IDS:'["a"]',DB},Date.parse('2026-12-24T01:00:00Z'));
  assert.equal(response.status,200);
  const data=await response.json();
  assert.deepEqual(Object.keys(data),['ok','from','to','asOf','teachers']);
  assert.deepEqual([data.from,data.to],['2026-12-21','2026-12-27']);
  const regular=n=>({date:'2026-12-'+n,startMinute:990,endMinute:1080});
  assert.deepEqual(data.teachers,[{staffId:'a',complete:true,ranges:[
    ...[21,22,23,24].map(regular),{date:'2026-12-26',startMinute:600,endMinute:660},regular(27)]}]);
  db.close();
});
