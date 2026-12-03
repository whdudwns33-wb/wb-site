import render from '../naesin-ko/render.js';
import { allowedApp } from './haru-api.mjs';

const ROOT = '/api/naesin-ko/';
const FORMATS = ['mc5', 'essay', 'ox'];
const MAX_PACKS = 20;
const MAX_ITEMS = 60;
const ID = /^[a-f0-9-]{36}$/;
const CODE = /^[a-zA-Z0-9-]{3,20}$/;
const BOOKS = {
  'mirae-minbyeonggon':'미래엔(민병곤)', 'mirae-shinyoungsik':'미래엔(신유식)', 'mirae-bangminho':'미래엔(방민호)',
  'bisang-kimjinsu':'비상(김진수)', 'bisang-parkyeongmin':'비상(박영민)', 'bisang-parkhyeonsuk':'비상(박현숙)',
  'bisang-kanghoyeong':'비상(강호영)', 'bisang-choiinyeong':'비상(최인영)', 'bisang-leegwangyu':'비상(이관규)',
  'jihak-lisamhyeong':'지학사(이삼형)', 'donga-lisamhyeong':'동아(이삼형)', 'jihak-seohyeok':'지학사(서혁)', 'changbi-leedoyeong':'창비(이도영)',
  'changbi-choiwonsik':'창비(최원식)', 'changbi-choihyeongyong':'창비(최형용)', 'cheonjae-nomisuk':'천재(노미숙)',
  'cheonjae-parkyeongmok':'천재(박영목)', 'cheonjae-jeonghoung':'천재(정호웅)', 'cheonjae-kimsuhak':'천재(김수학)',
  'cheonjae-cheongyeongnok':'천재(천경록)', 'haenaem-kangyanghui':'해냄(강양희)', 'haenaem-songseunghun':'해냄(송승훈)',
};
const SUBJECTS = {'common-ko-1':'공통국어 1','common-ko-2':'공통국어 2',literature:'문학',
  'reading-writing':'독서와 작문','speech-language':'화법과 언어'};
const GENRES = {poem:'시',novel:'소설',drama:'극',essay:'수필'};
const own = (object, key) => Object.hasOwn(object || {}, key);
const j = (status, body) => ({status, body});
const fail = (status, error, extra) => j(status, {error, ...extra});
const text = (value, limit=12000) => {
  if (typeof value !== 'string' || value.length > limit) return '';
  return value.replace(/<\/?(?:b|strong|em|u)>/gi, '').trim();
};

function packOption(id) {
  const middle = /^(20\d\d)-([a-z-]+)-m([123])-([12])-(U\d+|MOCK)$/.exec(id);
  if (middle) {
    const [, revision,key,grade,term,unit] = middle;
    return {id, grade:'중'+grade, key, book:BOOKS[key] || key, edition:revision, category:'교과서',
      unit:term+'학기 '+(unit==='MOCK'?'모의고사':unit.slice(1)+'단원')};
  }
  const high = /^(20\d\d)-([a-z-]+)-(h1|h23)-([a-z0-9-]+)-U(\d+)$/.exec(id);
  if (high && own(SUBJECTS,high[4])) {
    const [,revision,publisher,grade,subject,unit] = high;
    return {id, grade:grade==='h1'?'고1':'고2·3', key:publisher+'-'+subject,
      book:(BOOKS[publisher] || publisher)+' · '+SUBJECTS[subject], edition:revision, category:'교과서',unit:unit+'단원'};
  }
  const lit = /^lit-([a-z]+)-(\d+)$/.exec(id);
  if (lit && own(GENRES,lit[1])) return {id,grade:'공통',key:'lit-'+lit[1],book:'갈래별 문학 · '+GENRES[lit[1]],category:'공통 자료',unit:'자료 '+Number(lit[2])};
  const grammar = /^gram-(\d+)-(\d+)$/.exec(id);
  if (grammar) return {id,grade:'공통',key:'gram',book:'국어 문법',category:'공통 자료',unit:grammar[1]+'단원 '+grammar[2]+'절'};
  return null;
}

function level(item) {
  const series = typeof item.source?.series==='string'?item.source.series.trim().replace(/\s+/g,' '):'';
  if (['기본문제','기본 문제','수준별_기본','개념완성','개념완성 step1.이해전략','개념완성 step2.풀이전략'].includes(series)) return 'basic';
  if (['발전문제','최상위 공략','최상위'].includes(series)) return 'advanced';
  if (['대표유형','실력완성','풀이완성'].includes(series)) return 'standard';
  return 'unclassified';
}

const STEM_ENTITIES={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'",'&#39;':"'"};
function parseStem(value) {
  if (typeof value!=='string' || value.length>12000) return [];
  let bold=false;
  const parts=[];
  // 추출기가 만든 발문의 <b>만 표시 정보로 쓰고, 나머지는 모두 일반 텍스트다.
  for (const chunk of value.trim().split(/(<\/?b>)/ig)) {
    if (/^<\/?b>$/i.test(chunk)) {bold=chunk[1]!=='/';continue;}
    if (chunk) parts.push({text:chunk.replace(/&(?:amp|lt|gt|quot|apos|#39);/g,entity=>STEM_ENTITIES[entity]),...(bold?{bold:true}:{})});
  }
  return parts;
}

function eligibleQuestion(pack, item, indexes) {
  const {format,id,setId,workId} = item;
  const stemParts=parseStem(item.stem);
  const stem=stemParts.map(part=>part.text).join('').trim();
  if (!stem || !FORMATS.includes(format) || typeof id!=='string') return null;
  const {sets,works,rendered}=indexes;
  const group=setId?'set/'+setId:workId?'work/'+workId:null;
  if (group && !rendered.has(group)) {
    const ref=setId ? sets.get(setId) : null;
    const complete=setId ? ref?.works?.length && ref.works.every(work=>hasPassage(work.text || works.get(work.workId)?.text))
      : hasPassage(works.get(workId)?.text);
    rendered.set(group,complete?render.passageHtml(pack,item):'');
  }
  const passage=rendered.get(group)||'';
  if (!passage && (group || item.refMarks?.length || item.targetLabels?.length)) return null;
  const explanation = text(item.explanation?.main);
  const perChoice=Object.fromEntries([1,2,3,4,5].map(no=>[no,text(item.explanation?.perChoice?.[no])]).filter(([,value])=>value));
  const bogi = text(item.bogi?.text);
  const question = {id,format,stem,...(stemParts.some(part=>part.bold)?{stemParts}:{}), ...(bogi?{bogi}:{}), ...(explanation?{explanation}:{}),
    ...(Object.keys(perChoice).length?{perChoice}:{})};
  if (format==='mc5') {
    const choices = (item.choices || []).map(({no,text:label})=>({no,text:text(label)}));
    if (choices.length!==5 || choices.some((choice,index)=>choice.no!==index+1 || !choice.text) ||
      !choices.some(choice=>choice.no===item.answer)) return null;
    Object.assign(question,{choices,answer:item.answer,points:1});
  } else if (format==='ox') {
    if (typeof item.answer!=='boolean') return null;
    Object.assign(question,{answer:item.answer,points:1});
  } else {
    if (!Array.isArray(item.rubric) || !item.rubric.length || !Number.isInteger(item.totalPoints) || item.totalPoints<1) return null;
    const rubric = item.rubric.map(row=>({element:text(row.element,300),points:row.points,
      keywords:(Array.isArray(row.keywords)?row.keywords:[]).map(keyword=>text(keyword,120)).filter(Boolean)}));
    if (rubric.some(row=>!row.element || !Number.isInteger(row.points) || row.points<1) ||
      rubric.reduce((sum,row)=>sum+row.points,0)!==item.totalPoints) return null;
    const conditions = (item.conditions||[]).map(conditionText).filter(Boolean);
    const modelAnswers = (item.modelAnswers||[]).map(value=>text(value)).filter(Boolean);
    Object.assign(question,{conditions,modelAnswers,rubric,points:item.totalPoints});
  }
  return {question,passage,group:passage?pack.packId+'/'+group:null};
}

function hasPassage(content) {
  return Array.isArray(content?.paragraphs) && content.paragraphs.some(Boolean) ||
    Array.isArray(content?.stanzas) && content.stanzas.some(stanza=>stanza.lines?.some(Boolean));
}

function conditionText(condition) {
  if (!condition || typeof condition!=='object') return '';
  const direct = text(condition.text || condition.label || condition.prompt,500);
  if (direct) return direct;
  const raw = text(condition.word || condition.form || condition.value,250);
  const labels = {sentences:'문장',chars:'글자',words:'단어'};
  const bounds = typeof condition.min==='number' || typeof condition.max==='number'
    ? [Number.isFinite(condition.min)?condition.min+' 이상':'',Number.isFinite(condition.max)?condition.max+' 이하':''].filter(Boolean).join(' / ') : '';
  if (bounds && own(labels,condition.kind)) return labels[condition.kind]+' 수 '+bounds;
  if (raw && condition.kind==='include') return '포함할 표현 '+raw;
  if (raw && condition.kind==='quote') return '인용할 표현 '+raw;
  if (raw && condition.kind==='form') return raw;
  return '';
}

function pickAcrossPacks(buckets, count) {
  const picked=[];
  while (picked.length<count) {
    let changed=false;
    for (const bucket of buckets) {
      if (!bucket.length) continue;
      changed=true;
      picked.push(bucket.pop());
      if (picked.length===count) break;
    }
    if (!changed) break;
  }
  return picked;
}

function shuffled(buckets) {
  return buckets.map(bucket=>{
    for (let i=bucket.length-1;i>0;i--) {
      const j=Math.floor(Math.random()*(i+1));
      [bucket[i],bucket[j]]=[bucket[j],bucket[i]];
    }
    return bucket;
  });
}

function buildPaper(packs, input) {
  const availability=Object.fromEntries(FORMATS.map(format=>[format,0]));
  const seen=new Set();
  const passageKeys=new Map();
  const buckets=packs.map(pack=>{
    const indexes={sets:new Map((pack.sets||[]).map(set=>[set.setId,set])),
      works:new Map((pack.works||[]).map(work=>[work.workId,work])),rendered:new Map()};
    const options=Object.fromEntries(FORMATS.map(format=>[format,[]]));
    for (const item of pack.items) {
      const difficulty=level(item);
      if (input.difficulty!=='any' && input.difficulty!==difficulty &&
        !(input.includeUnclassifiedEssays && item.format==='essay' && difficulty==='unclassified')) continue;
      const candidate=eligibleQuestion(pack,item,indexes);
      if (!candidate) continue;
      const {question,passage}=candidate;
      // 같은 지문과 문항이 여러 시리즈에 실려도 한 번만 뽑는다.
      if (!passageKeys.has(passage)) passageKeys.set(passage,passageKeys.size);
      const key=JSON.stringify([question.format,question.stem,question.bogi,question.choices,passageKeys.get(passage)]);
      if(seen.has(key))continue;
      seen.add(key);
      availability[question.format]++;
      options[question.format].push(candidate);
    }
    return options;
  });
  if (FORMATS.some(format=>input.counts[format]>availability[format])) return {availability};
  const selected=FORMATS.flatMap(format=>pickAcrossPacks(shuffled(buckets.map(bucket=>bucket[format])),input.counts[format]));
  const grouped=new Map();
  const passages={};
  for (const [index,row] of selected.entries()) {
    const key=row.group||'standalone-'+index;
    if (!grouped.has(key)) grouped.set(key,[]);
    grouped.get(key).push(row);
  }
  const items=[];
  for (const group of grouped.values()) {
    const passageId=group[0].passage?'passage-'+(Object.keys(passages).length+1):null;
    if (passageId) passages[passageId]=group[0].passage;
    for (const row of group) {
      const {id,...question}=row.question;
      items.push({...question,number:items.length+1,...(passageId?{passageId}:{})});
    }
  }
  const sources=[...new Set(packs.map(pack=>text(pack.source?.provider,100)).filter(Boolean))];
  return {availability,items,passages,sources};
}

function studentPaper(paper) {
  return {...paper,items:paper.items.map(({number,format,stem,stemParts,points,bogi,conditions,choices,passageId})=>
    ({number,format,stem,stemParts,points,bogi,conditions,choices,passageId}))};
}

function studentAttempt(attempt) {
  if (!attempt.score) return attempt;
  const {objective,...score}=attempt.score;
  return {...attempt,score};
}
const emptyAttempt = () => ({revision:0,answers:{},submittedAt:null});
const decode = (row, column) => row ? JSON.parse(row[column]) : null;

export function createKoPaperStore(sql) {
  sql('CREATE TABLE IF NOT EXISTS ko_papers (id TEXT PRIMARY KEY, created TEXT NOT NULL, title TEXT NOT NULL, paper TEXT NOT NULL)');
  sql(`CREATE TABLE IF NOT EXISTS ko_assignments (
    paper_id TEXT NOT NULL, student TEXT NOT NULL, attempt TEXT,
    PRIMARY KEY (paper_id, student), FOREIGN KEY (paper_id) REFERENCES ko_papers(id)
  )`);
  sql('CREATE INDEX IF NOT EXISTS ko_assignments_student ON ko_assignments(student, paper_id)');
  const paper = id => decode(sql('SELECT paper FROM ko_papers WHERE id=?',id)[0],'paper');
  const attempt = (id,student) => sql('SELECT attempt FROM ko_assignments WHERE paper_id=? AND student=?',id,student)[0];
  const updateAttempt=(id,student,revision,value)=>sql(`UPDATE ko_assignments SET attempt=?
    WHERE paper_id=? AND student=? AND COALESCE(json_extract(attempt,'$.revision'),0)=? RETURNING student`,
  JSON.stringify(value),id,student,revision).length===1;
  return function operate(action,args) {
    const {id, student, codes, revision, submit} = args;
    if (action==='dropStudent') {
      sql('DELETE FROM ko_assignments WHERE student=?',student);
      return j(200,{ok:true});
    }
    if (action==='create') {
      sql('INSERT INTO ko_papers VALUES (?, ?, ?, ?)',args.paper.id,args.paper.createdAt,args.paper.title,JSON.stringify(args.paper));
      return j(201,{paper:args.paper,availability:args.availability});
    }
    if (action==='list') {
      return j(200,{papers:sql('SELECT id,title,created AS createdAt FROM ko_papers ORDER BY created DESC LIMIT 200')});
    }
    if (action==='mine') {
      return j(200,{papers:sql(`SELECT p.id,p.title,p.created AS createdAt,a.attempt FROM ko_assignments a
        JOIN ko_papers p ON p.id=a.paper_id WHERE a.student=? ORDER BY p.created DESC LIMIT 200`,student)
        .map(({attempt,...row})=>({...row,submittedAt:attempt?JSON.parse(attempt).submittedAt:null}))});
    }
    const chosen=paper(id);
    if (!chosen) return fail(404,'시험지를 찾을 수 없어요.');
    if (action==='get') return j(200,{paper:chosen});
    if (action==='assign') {
      sql('INSERT OR IGNORE INTO ko_assignments (paper_id,student) VALUES '+codes.map(()=>'(?,?)').join(','),
        ...codes.flatMap(code=>[id,code]));
      return j(200,{ok:true});
    }
    if (action==='results') return j(200,{results:sql('SELECT student,attempt FROM ko_assignments WHERE paper_id=? ORDER BY student',id)
      .map(row=>({code:row.student,attempt:decode(row,'attempt')}))});
    const row=attempt(id,student);
    if (!row) return fail(404,'배정받은 시험지를 찾을 수 없어요.');
    const current=decode(row,'attempt')||emptyAttempt();
    if (action==='grade') {
      if (!current.submittedAt || revision!==current.revision) return fail(409,'제출 또는 채점 상태가 바뀌었습니다. 다시 불러와 주세요.');
      const essays=chosen.items.filter(item=>item.format==='essay');
      const points=args.points;
      if (!essays.length || !points || Array.isArray(points) || Object.keys(points).length!==essays.length ||
        essays.some(item=>!Number.isInteger(points[item.number]) || points[item.number]<0 || points[item.number]>item.points))
        return fail(400,'서술형 문항의 배점 범위를 확인해 주세요.');
      const next={...current,revision:current.revision+1,score:{...current.score,essayPending:0,essayPoints:points,
        essayEarned:essays.reduce((sum,item)=>sum+points[item.number],0),essayTotal:essays.reduce((sum,item)=>sum+item.points,0)}};
      return updateAttempt(id,student,revision,next) ? j(200,{attempt:next})
        : fail(409,'다른 기기에서 답안이 바뀌었습니다. 최신 답안을 다시 열어 주세요.');
    }
    if (action==='open') return j(200,{paper:studentPaper(chosen),attempt:studentAttempt(current)});
    if (action!=='save') return fail(404,'없는 기능이에요.');
    if (current.submittedAt) return submit?j(200,{attempt:studentAttempt(current)}):fail(409,'이미 제출한 답안입니다.');
    if (revision!==current.revision) return fail(409,'다른 기기에서 답안이 바뀌었습니다. 최신 답안을 다시 열어 주세요.');
    const answers=validateAnswers(chosen,args.answers);
    if (!answers) return fail(400,'답안 형식을 확인해 주세요.');
    const next={revision:current.revision+1,answers,submittedAt:submit?new Date().toISOString():null};
    if (submit) next.score=scorePaper(chosen,answers);
    return updateAttempt(id,student,revision,next) ? j(200,{attempt:studentAttempt(next)})
      : fail(409,'다른 기기에서 답안이 바뀌었습니다. 최신 답안을 다시 열어 주세요.');
  };
}

function validateAnswers(paper, input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) return null;
  const result={};
  for (const [number,value] of Object.entries(input)) {
    if (!/^\d{1,2}$/.test(number) || String(Number(number))!==number) return null;
    const question=paper.items[Number(number)-1];
    if (!question) return null;
    if (question.format==='mc5' && question.choices.some(x=>x.no===value)) result[number]=value;
    else if (question.format==='ox' && typeof value==='boolean') result[number]=value;
    else if (question.format==='essay' && typeof value==='string' && value.length<=1500) result[number]=value.trim();
    else return null;
  }
  return result;
}

function scorePaper(paper, answers) {
  let objectiveEarned=0, objectiveTotal=0, essayPending=0;
  const objective={};
  for (const question of paper.items) {
    if (question.format==='essay') {essayPending++;continue;}
    objectiveTotal+=question.points;
    const correct=answers[question.number]===question.answer;
    objective[question.number]=correct;
    if (correct) objectiveEarned+=question.points;
  }
  return {objectiveEarned,objectiveTotal,essayPending,objective};
}

export function isKoPaperPath(path) {
  return /^\/api\/naesin-ko\/(?:admin\/)?papers(?:\/|$)/.test(path);
}

export async function handleKoPapers({path,method,who,getBody,query,store,papers}) {
  if (!who) return fail(401,'로그인이 필요합니다.');
  const route=path.slice(ROOT.length);
  const admin=route.startsWith('admin/');
  if (admin!==Boolean(who.admin)) return fail(403,'권한이 없습니다.');
  if (!admin && (!CODE.test(who.code||'') || !enrolled(await store.getStudent(who.code)))) return fail(403,'국어브레인 이용 계정을 확인해 주세요.');
  if (route==='admin/papers/catalog' && method==='GET') {
    const packs=(await store.getPackIds()||[]).map(packOption).filter(Boolean);
    return j(200,{packs});
  }
  if (route==='admin/papers/students' && method==='GET') {
    const students=[];
    for (const code of await store.listStudentCodes()) {
      if (!CODE.test(code)) continue;
      const student=await store.getStudent(code);
      if (enrolled(student) && typeof student.name==='string' && student.name) {
        students.push({code,name:student.name,grade:student.grade||'',cls:student.cls||''});
      }
    }
    return j(200,{students:students.sort((a,b)=>a.name.localeCompare(b.name,'ko')||a.code.localeCompare(b.code))});
  }
  if (!papers) return fail(503,'시험지 저장소를 준비 중입니다.');
  const id=query?.get('id');
  if (method==='GET') {
    if (route==='admin/papers') return id ? ID.test(id)?papers('get',{id}):fail(400,'시험지 번호를 확인해 주세요.') : papers('list',{});
    if (route==='papers') return papers('mine',{student:who.code});
    if (route==='papers/item' || route==='admin/papers/results') {
      if (!ID.test(id||'')) return fail(400,'시험지 번호를 확인해 주세요.');
      return admin ? papers('results',{id}) : papers('open',{id,student:who.code});
    }
  }
  if (method!=='POST') return fail(404,'없는 화면입니다.');
  const body=await getBody();
  if (!body || typeof body!=='object' || Array.isArray(body)) return fail(400,'요청을 확인해 주세요.');
  if (route==='admin/papers' || route==='admin/papers/availability') {
    const preview=route.endsWith('/availability');
    const title=text(body.title,90);
    const packIds=body.packIds;
    const counts=body.counts;
    const difficulty=body.difficulty;
    if ((!preview && !title) || !Array.isArray(packIds) || packIds.length<1 || packIds.length>MAX_PACKS ||
      new Set(packIds).size!==packIds.length || packIds.some(value=>typeof value!=='string'||!packOption(value)) ||
      !counts || FORMATS.some(format=>!Number.isInteger(counts[format]) || counts[format]<0 || counts[format]>MAX_ITEMS) ||
      !['any','basic','standard','advanced','unclassified'].includes(difficulty)) return fail(400,'교과서·단원·문항 수·난이도를 확인해 주세요.');
    const total=FORMATS.reduce((sum,format)=>sum+counts[format],0);
    if (total<1 || total>MAX_ITEMS) return fail(400,'시험지 문항은 1~60문항으로 정해 주세요.');
    const options=packIds.map(packOption);
    if (new Set(options.map(option=>[option.grade,option.edition,option.key].join('|'))).size!==1)
      return fail(400,'같은 학년·교과서의 단원만 선택해 주세요.');
    const registered=new Set((await store.getPackIds())||[]);
    if (packIds.some(value=>!registered.has(value))) return fail(409,'문제은행의 단원 목록이 바뀌었습니다. 다시 선택해 주세요.');
    const packs=(await Promise.all(packIds.map(value=>store.getPack(value)))).map(record=>record?.pack);
    if (packs.some((pack,index)=>pack?.packId!==packIds[index] || !Array.isArray(pack.items)))
      return fail(409,'문제은행에서 단원을 불러오지 못했습니다. 다시 선택해 주세요.');
    const {items,passages,availability,sources}=buildPaper(packs,{counts,difficulty,includeUnclassifiedEssays:body.includeUnclassifiedEssays===true});
    if (preview) return j(200,{availability});
    if (!items) return fail(422,'선택 범위에 요청한 문항이 부족합니다.',{availability});
    const paper={id:crypto.randomUUID(),title,createdAt:new Date().toISOString(),scope:options,difficulty,items,passages,sources};
    if (new TextEncoder().encode(JSON.stringify(paper)).length>900*1024)
      return fail(413,'지문 분량이 큽니다. 단원이나 문항 수를 줄여 주세요.');
    return papers('create',{paper,availability});
  }
  if (!ID.test(body.id||'')) return fail(400,'시험지 번호를 확인해 주세요.');
  if (route==='admin/papers/assign') {
    const codes=body.codes;
    if (!Array.isArray(codes) || !codes.length || codes.length>40 || new Set(codes).size!==codes.length ||
      codes.some(code=>typeof code!=='string'||!CODE.test(code))) return fail(400,'배정할 학생을 확인해 주세요.');
    if (!(await Promise.all(codes.map(code=>store.getStudent(code)))).every(enrolled))
      return fail(400,'국어브레인 이용 학생만 배정할 수 있습니다.');
    return papers('assign',{id:body.id,codes});
  }
  if (route==='admin/papers/grade') {
    if (typeof body.code!=='string' || !CODE.test(body.code) || !Number.isSafeInteger(body.revision) || body.revision<1 ||
      !body.points || typeof body.points!=='object' || Array.isArray(body.points)) return fail(400,'채점 정보를 확인해 주세요.');
    return papers('grade',{id:body.id,student:body.code,revision:body.revision,points:body.points});
  }
  if (route==='papers/save' || route==='papers/submit') {
    if (!Number.isSafeInteger(body.revision)||body.revision<0) return fail(400,'답안 저장 상태를 확인해 주세요.');
    return papers('save',{id:body.id,student:who.code,revision:body.revision,answers:body.answers,submit:route==='papers/submit'});
  }
  return fail(404,'없는 화면입니다.');
}

function enrolled(student) {
  return Boolean(student && !student.deleted && student.active!==false && allowedApp(student,'naesin-ko'));
}
