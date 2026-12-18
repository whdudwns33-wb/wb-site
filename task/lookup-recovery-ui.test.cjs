const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const source = readFileSync(join(__dirname,'index.html'),'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function block(start,end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end,from + start.length);
  assert(from >= 0 && to > from);
  return source.slice(from,to);
}

test('a failed first makeup lookup cannot infer orphan absences or a verified empty list', async () => {
  const result = await new AsyncFunction(`
    const SYNC_APP='task', route='makeup', today=()=> '2026-12-18', render=()=>{}, renderAfterSync=()=>{};
    const sync={auth:()=>({mode:'admin'}),post:async()=>{throw Error('fixture failed')}};
    const state={tasks:[{id:'lesson',studentId:'student'}],checks:{'lesson|2026-12-17':{att:'A'}}};
    const isRegularLessonTask=()=>true,isTestTeacherTask=()=>false,taskExcludedFromMakeupNeeds=()=>false;
    let makeupHasSnapshot=false,makeupLoaded=false,makeupLoading=false,makeupError='',makeupRows=[],
      makeupArchiveThrough='',makeupLiveMessage='',makeupLookupSession=0;
    ${block('async function loadMakeups(force)','function makeupReasonSelect(')}
    ${block('function makeupMissingAbsenceRows()','function makeupRecoveryHtml(')}
    await loadMakeups(false);
    const first={hasSnapshot:makeupHasSnapshot,orphans:makeupMissingAbsenceRows().length};
    makeupHasSnapshot=true;
    makeupError='';
    const verified=makeupMissingAbsenceRows().length;
    makeupRows=[{caseId:'known'}];
    await loadMakeups(true);
    return {first,verified,preserved:makeupRows.length,orphansAfterFailure:makeupMissingAbsenceRows().length};
  `)();
  assert.deepEqual(result, { first:{hasSnapshot:false,orphans:0},verified:1,preserved:1,orphansAfterFailure:0 });
});

test('failed admin refresh keeps the last successful date and does not present it under a different date', async () => {
  const result = await new AsyncFunction(`
    const SYNC_APP='task', route='feedback', session={isAdmin:true}, render=()=>{};
    const feedbackDateKey=x=>x;
    const sync={auth:()=>({mode:'admin'}),post:async()=>{throw Error('fixture failed')}};
    let feedbackDateFilter='2026-12-18', feedbackDateQueue=[{requestKey:'fbr_sample'}],
      feedbackDateQueueLoadedDate=feedbackDateFilter,feedbackDateQueueLoadingDate='',feedbackDateQueueErrorDate='',
      feedbackDateQueueError='',feedbackDateQueueRequestSeq=0;
    ${block('async function loadFeedbackDateQueue(date, force)','async function loadOwnFeedbackQueue(')}
    await loadFeedbackDateQueue(feedbackDateFilter,true);
    const previousErrorDate=feedbackDateQueueErrorDate;
    feedbackDateFilter='2026-12-17';
    await loadFeedbackDateQueue(feedbackDateFilter,true);
    return {previousErrorDate,errorDate:feedbackDateQueueErrorDate,verifiedDate:feedbackDateQueueLoadedDate,
      retained:feedbackDateQueue.map(row=>row.requestKey)};
  `)();
  assert.deepEqual(result,{previousErrorDate:'2026-12-18',errorDate:'2026-12-17',verifiedDate:'2026-12-18',retained:['fbr_sample']});
  assert.match(source,/const dateLoaded = feedbackDateQueueLoadedDate === feedbackDateFilter/);
});
