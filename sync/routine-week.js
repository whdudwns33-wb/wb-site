import { digest } from './task-director.js';
import { peerLessonEntries } from './peer-lesson-read.js';
import { flexibleWeekendAllowedOn, weekendAttendancePolicyOn } from './weekend-flex.js';
import { clockMinute } from './student-next-schedule.js';

const reply = (body, status = 200) => Response.json(body, {status, headers:{'Cache-Control':'private, no-store'}});
const day = ms => new Date(ms).toISOString().slice(0,10);
const dateOffset = 86400000;

function validRange(start, end) {
  return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end < 1440;
}

function incompleteSchedule(task, monday) {
  if (task.makeupCaseId || task.lessonInstanceType === 'makeup') return false;
  for (let offset = 0; offset < 7; offset++) {
    const date = day(monday + offset * dateOffset);
    if ((task.start || task.startDate) > date || (task.end || task.endDate || '9999') < date) continue;
    const policy = weekendAttendancePolicyOn(task, date);
    if (policy === 'invalid') return true;
    if (policy === 'flexible') continue;
    const weekday = new Date(date).getUTCDay();
    if (!task.scheduleSlots?.length) {
      // 구형 수업은 종료 시각이 없어 빈 시간으로 확정할 수 없다.
      if (task.repeat === 'days' && Array.isArray(task.days) && !task.days.map(Number).includes(weekday)) continue;
      if (task.repeat === 'once' && task.start !== date) continue;
      if (task.repeat === 'weekday' && [0,6].includes(weekday)) continue;
      return true;
    }
    for (const slot of task.scheduleSlots) {
      if ((slot.validFrom || slot.startDate) > date || (slot.validTo || slot.endDate || '9999') < date) continue;
      if (!Array.isArray(slot.days) || !slot.days.length) return true;
      if (slot.days.map(Number).includes(weekday) &&
          !validRange(clockMinute(slot.startTime), clockMinute(slot.endTime))) return true;
    }
  }
  return false;
}

export async function routineWeek(request, env, now = Date.now()) {
  if (request.method !== 'GET') return reply({ok:false},405);
  if (request.headers.has('Origin') || new URL(request.url).search) return reply({ok:false},403);
  const key = env.TASK_ROUTINE_READ_SECRET;
  const token = request.headers.get('Authorization')?.match(/^Bearer (wbt_rt_[\w-]{43})$/)?.[1];
  if (!token || !key || [env.TASK_ADMIN_SECRET,env.TASK_TOWER_READ_SECRET,env.TASK_MCP_READ_SECRET].includes(key)
      || await digest(token) !== await digest(key)) return reply({ok:false},401);
  try {
    const ids = JSON.parse(env.TASK_ROUTINE_STAFF_IDS);
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.trim()) ||
        new Set(ids).size !== ids.length) throw Error();
    const kst = now + 9*3600000;
    const monday = kst - ((new Date(kst).getUTCDay()+6)%7)*dateOffset;
    const from = day(monday), to = day(monday+6*dateOffset);
    const query = (sql,...params) => env.DB.prepare(sql).bind('task',...params);
    const results = await env.DB.batch([
      query("SELECT id,data FROM staff WHERE app=?"),
      query("SELECT owner,data FROM tasks WHERE app=? AND (json_extract(data,'$.title') LIKE '[수업]%' OR json_extract(data,'$.title') LIKE '[컨설팅]%')"),
      query("SELECT case_id,student_id,confirmed_staff_id,confirmed_start_at,confirmed_end_at,status FROM makeup_cases WHERE app=? AND substr(confirmed_start_at,1,10) BETWEEN ? AND ?",from,to),
      query("SELECT staff_id,lesson_task_id,student_id,visit_id,source_date,visit_date,check_in_at,check_out_at,status FROM weekend_actual_visits WHERE app=? AND status<>'cancelled' AND (visit_date BETWEEN ? AND ? OR source_date BETWEEN ? AND ?)",from,to,from,to),
      // 휴강표에는 app 열이 없다(/academy-closures 와 같은 원본).
      env.DB.prepare("SELECT day FROM task_academy_closures WHERE closed=1 AND day BETWEEN ? AND ?").bind(from,to)
    ]);
    const [staff,tasks,cases,visits,closureRows] = results.map(r=>{
      if (!r.success || !Array.isArray(r.results)) throw Error();
      return r.results;
    });
    const closed = new Set(closureRows.map(r=>r.day));
    const teachers = ids.map(staffId=>{
      const person = staff.find(s=>s.id===staffId);
      if (!person) return {staffId,complete:false};
      const info = JSON.parse(person.data);
      if (info.deleted || info.active===false) return {staffId,complete:false};
      const assigned = tasks.filter(t=>t.owner===staffId).map(t=>JSON.parse(t.data)).filter(t=>!t.deleted);
      if (assigned.some(t=>t.staffId!==staffId || t.scheduleStatus==='needs_review' || incompleteSchedule(t,monday))) return {staffId,complete:false};
      const actual = visits.filter(v=>v.staff_id===staffId);
      const entries = peerLessonEntries(assigned,{},cases,actual,from,to);
      for (const task of assigned) {
        for (const plan of task.weekendPlans || []) {
          const date = plan.date;
          if (date<from || date>to || date<day(kst) || task.start>date || (task.end && task.end<date) ||
              !flexibleWeekendAllowedOn(task,date) || actual.some(v=>v.lesson_task_id===task.id &&
              (v.visit_date===date || v.source_date===date))) continue;
          entries.push({date,slot:{startMinute:clockMinute(plan.startTime),endMinute:clockMinute(plan.endTime)}});
        }
      }
      if (entries.some(({slot}) => !validRange(slot.startMinute, slot.endMinute))) {
        return {staffId,complete:false};
      }
      const ranges = entries.filter(({date})=>!closed.has(date)).map(({date,slot:{startMinute,endMinute}})=>({date,startMinute,endMinute}));
      return {staffId,complete:true,ranges};
    });
    return reply({ok:true,from,to,asOf:new Date(now).toISOString(),teachers});
  } catch {
    return reply({ok:false},503);
  }
}
