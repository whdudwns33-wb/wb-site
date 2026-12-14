'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const core = require('./lesson-form-core.js');
const source = fs.readFileSync(__dirname + '/index.html', 'utf8');
const draftFn = source.slice(source.indexOf('function lessonDraftFromTask('), source.indexOf('function lessonTextField('));
const slotFn = source.slice(source.indexOf('function lessonSlotHtml('), source.indexOf('function lessonBatchSlotHtml('));
const context = { today: () => '2026-10-16', lessonHoursValue: value => value || '', lessonRegistrationIsoDate: value => value || '', esc: String, DOW: ['일','월','화','수','목','금','토'] };
vm.createContext(context);
vm.runInContext(draftFn + slotFn, context);
const slots = [
  {slotId:'past',days:[1],startTime:'16:00',endTime:'16:50',lessonHours:'1T',validFrom:'2026-08-04',validTo:'2026-09-28'},
  {slotId:'new',days:[1],startTime:'15:30',endTime:'16:20',lessonHours:'1T',validFrom:'2026-09-29'}
];
const draft = context.lessonDraftFromTask({id:'sample',studentName:'샘플',start:'2026-08-04',scheduleSlots:slots});
assert.equal(draft.scheduleSlots[0].validTo, '2026-09-28');
assert.equal(draft.scheduleSlots[1].slotId, 'new');
const html = context.lessonSlotHtml(draft.scheduleSlots[0],0);
assert.match(html,/지난 시간표/);
assert.doesNotMatch(html,/<input|lessonslotdel|<details[^>]*\bopen/);
const resolved = core.resolveSchedule({scheduleSlots:slots});
assert.ok(!JSON.stringify(resolved).includes('overlapping_slots'));
console.log('versioned schedule draft and read-only history tests passed');

context.lessonAssignmentScheduleText = slots => slots.map(s => s.startTime + '-' + s.endTime).join(', ');
const summaryFn = source.slice(source.indexOf('function lessonCurrentScheduleText('), source.indexOf('async function submitLessonAssignmentRequest('));
vm.runInContext(summaryFn, context);
const futureSlots = slots.concat([{slotId:'future',days:[1],startTime:'17:30',endTime:'18:20',validFrom:'2026-10-19'}]);
const summary = context.lessonCurrentScheduleText({scheduleSlots:futureSlots});
assert.doesNotMatch(summary,/16:00/);
assert.match(summary,/현재: 15:30-16:20/);
assert.match(summary,/2026-10-19부터:.*17:30-18:20/);
context.today = () => '2026-10-20';
const expired = {...slots[1],validTo:'2026-10-18'};
assert.doesNotMatch(context.lessonCurrentScheduleText({scheduleSlots:[slots[0],expired,futureSlots[2]]}),/15:30|16:00/);
context.lessonDraft = {_sourceTaskId:'sample',scheduleSlots:[{days:[1],startTime:'16:00',endTime:'16:50'}]};
context.taskById = () => ({start:'2026-08-04',scheduleSlots:slots});
context.daysForDisplay = days => [...days].sort();
context.session = {};
vm.runInContext(source.slice(source.indexOf('function currentLessonDraft('),source.indexOf('function assignedLessonStudents(')),context);
assert.equal(context.currentLessonDraft().scheduleSlots[0].validTo,'2026-09-28');
assert.match(context.lessonSlotHtml(context.lessonDraft.scheduleSlots[0],0),/지난 시간표/);
console.log('current/future summaries and legacy draft recovery passed');

const briefingCode = source.slice(source.indexOf('function lessonWorkInstructionHtml('), source.indexOf('function showTodayLessonBriefing('));
const scheduleTextCode = source.slice(source.indexOf('function lessonAssignmentScheduleText('), source.indexOf('async function submitLessonAssignmentRequest('));
const display = new Function('groupedScheduleSlotsForDisplay', 'lessonScheduleSlotLabel', 'today', 'esc', 'studentChangedFieldSet', 'lessonAdminRequestsHtml',
  scheduleTextCode + briefingCode + '\nreturn lessonWorkInstructionHtml;')(
  rows => rows, slot => slot.startTime + '–' + slot.endTime, () => '2026-10-20', String, () => new Set(), () => ''
);
const changingLesson = {
  start: '2026-08-04', subject: '독해력수업', scheduleText: '18:00–18:50',
  scheduleSlots: [slots[0], { ...slots[1], validTo: '2026-10-18' }, { ...futureSlots[2], startTime:'18:00',endTime:'18:50' }]
};
assert.match(display(changingLesson,'2026-10-12'),/15:30–16:20/);
assert.doesNotMatch(display(changingLesson,'2026-10-12'),/16:00–16:50|18:00–18:50/);
assert.match(display(changingLesson,'2026-10-20'),/18:00–18:50/);
assert.doesNotMatch(display(changingLesson,'2026-10-20'),/15:30–16:20|16:00–16:50/);

const cacheCode = source.slice(source.indexOf('function load('), source.indexOf('function save()'));
const cached = {
  tasks: [{id:'same',updatedAt:1,lessonRevision:1},{id:'same',updatedAt:2,lessonRevision:2},
    {id:'separate-friday',updatedAt:1,lessonRevision:1},{id:'same',updatedAt:1,lessonRevision:1}],
  checks: {'same|2026-10-12':{taskId:'same',date:'2026-10-12',note:'합성 보존 메모'}}
};
const loadCached = new Function('localStorage','blankState','LS_KEY',
  'let state;\n' + cacheCode + '\nload(); return state;'
);
const loaded = loadCached({getItem:() => JSON.stringify(cached)}, () => ({tasks:[],checks:{},settings:{}}), 'test');
assert.deepEqual(loaded.tasks.map(row => [row.id,row.updatedAt]), [['same',2],['separate-friday',1]]);
assert.deepEqual(loaded.checks,cached.checks);
