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
