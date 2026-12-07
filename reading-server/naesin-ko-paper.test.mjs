import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { handleKoPapers, createKoPaperStore } from './naesin-ko-paper.mjs';

const codes=['synthetic-a','synthetic-b'];
const packId='2022-bisang-parkyeongmin-m2-2-U3';
const sampleWork={workId:'w1',title:'합성 지문',text:{paragraphs:['바람이 분다.']},lineNotes:[{anchor:'바람',note:'숨길 해설'}]};
const pack={packId, grade:'중2', publisher:'비상(박영민)', revision:'2022', semester:2,unit:3,
  works:[sampleWork],sets:[{setId:'s1',works:[{workId:'w1',label:'(가)'}],marks:[{anchorText:'바람',symbol:'㉠'}]}],
  source:{provider:'합성 자료'},
  items:[
    {id:'q1',format:'mc5',setId:'s1',stem:'&lt;보기&gt;에서 ㉠의 설명으로 옳지 <b>않은</b> 것은?',choices:[1,2,3,4,5].map(no=>({no,text:'선지 '+no})),
      answer:2,explanation:{main:'교사용 근거'},source:{series:'최상위 공략'}},
    {id:'q2',format:'essay',setId:'s1',stem:'설명하시오.',conditions:[{kind:'include',text:'한 문장'}],modelAnswers:['모범 문장'],
      rubric:[{element:'기준',keywords:['바람'],points:2}],totalPoints:2,source:{series:'서술형 공략'}},
    {id:'q3',format:'mc5',setId:'absent',stem:'지문 미등록',choices:[1,2,3,4,5].map(no=>({no,text:String(no)})),answer:1},
    {id:'q4',format:'mc5',workId:'absent',stem:'윗글에서 올바른 설명은?',choices:[1,2,3,4,5].map(no=>({no,text:String(no)})),answer:1},
  ]};

test('printed and online questions use one frozen, authorized paper and keep draft/receipt consistent', async ()=>{
  const db=new DatabaseSync(':memory:');
  const papers=createKoPaperStore((sql,...args)=>db.prepare(sql).all(...args));
  const store={getPackIds:async()=>[packId],getPack:async()=>({pack}),getStudent:async code=>codes.includes(code)?{code,apps:['naesin-ko']}:null};
  const admin={admin:true}, first={code:codes[0]}, other={code:codes[1]};
  const input={title:'합성 시험지',packIds:[packId],counts:{mc5:1,essay:1,ox:0},difficulty:'any'};
  const api=(path,method,who,body,query)=>handleKoPapers({path:'/api/naesin-ko/'+path,method,who,getBody:async()=>body,
    query:new URLSearchParams(query),store,papers});
  try {
    assert.equal((await api('admin/papers/catalog','GET',first)).status,403);
    const catalog=await api('admin/papers/catalog','GET',admin);
    assert.equal(catalog.body.packs[0].grade,'중2');
    assert.equal(catalog.body.packs[0].book,'비상(박영민)');
    assert.equal((await api('admin/papers','POST',admin,{...input,difficulty:'advanced'})).status,422);
    const mixed=await api('admin/papers/availability','POST',admin,{...input,difficulty:'advanced',includeUnclassifiedEssays:true});
    assert.deepEqual(mixed.body.availability,{mc5:1,essay:1,ox:0});
    const availability=await api('admin/papers/availability','POST',admin,{...input,title:''});
    assert.deepEqual(availability.body.availability,{mc5:1,essay:1,ox:0});
    assert.deepEqual((await api('admin/papers','GET',admin)).body.papers,[]);
    const result=await api('admin/papers','POST',admin,input);
    assert.equal(result.status,201);
    const paper=result.body.paper,id=paper.id;
    assert.equal(paper.items.length,2);
    assert.equal(paper.items[0].stem,'<보기>에서 ㉠의 설명으로 옳지 않은 것은?');
    assert.deepEqual(paper.items[0].stemParts.find(part=>part.bold),{text:'않은',bold:true});
    assert.equal(Object.keys(paper.passages).length,1);
    assert.match(Object.values(paper.passages)[0],/㉠/);
    assert.doesNotMatch(Object.values(paper.passages)[0],/숨길 해설/);
    assert.equal((await api('papers/item','GET',first,null,{id})).status,404);
    assert.equal((await api('admin/papers/assign','POST',admin,{id,codes:['missing']})).status,400);
    assert.equal((await api('admin/papers/assign','POST',admin,{id,codes:[codes[0]]})).status,200);
    const list=await api('papers','GET',first);
    assert.equal(list.body.papers[0].id,id);
    assert.deepEqual((await api('papers','GET',other)).body.papers,[]);
    assert.equal((await api('papers/item','GET',other,null,{id})).status,404);
    const online=await api('papers/item','GET',first,null,{id});
    assert.deepEqual(online.body.paper.items.map(x=>x.stem),paper.items.map(x=>x.stem));
    assert.doesNotMatch(JSON.stringify(online.body),/교사용 근거|모범 문장|"answer"|"rubric"/);
    const answers={1:2,2:'바람이 붑니다.'};
    assert.equal((await api('papers/save','POST',first,{id,revision:0,answers})).status,200);
    assert.equal((await api('papers/save','POST',first,{id,revision:0,answers:{1:1}})).status,409);
    assert.deepEqual((await api('papers/item','GET',first,null,{id})).body.attempt.answers,answers);
    const submit=await api('papers/submit','POST',first,{id,revision:1,answers});
    assert.equal(submit.status,200);
    assert.equal(submit.body.attempt.score.objectiveEarned,1);
    assert.equal(submit.body.attempt.score.essayPending,1);
    assert.equal((await api('papers/save','POST',first,{id,revision:2,answers})).status,409);
    assert.deepEqual((await api('papers/submit','POST',first,{id,revision:1,answers})).body.attempt,submit.body.attempt);
    assert.equal(submit.body.attempt.score.objective,undefined);
    const teacherAttempt=(await api('admin/papers/results','GET',admin,null,{id})).body.results[0].attempt;
    assert.deepEqual(teacherAttempt.score.objective,{1:true});
    assert.deepEqual(teacherAttempt.answers,submit.body.attempt.answers);
    const grade={id,code:codes[0],revision:2,points:{2:1}};
    assert.equal((await api('admin/papers/grade','POST',first,grade)).status,403);
    assert.equal((await api('admin/papers/grade','POST',admin,{...grade,points:{2:3}})).status,400);
    assert.equal((await api('admin/papers/grade','POST',admin,grade)).status,200);
    assert.equal((await api('admin/papers/grade','POST',admin,grade)).status,409);
    assert.equal((await api('papers/item','GET',first,null,{id})).body.attempt.score.essayEarned,1);
    papers('dropStudent',{student:codes[0]});
    assert.equal((await api('papers/item','GET',first,null,{id})).status,404);
  } finally { db.close(); }
});
