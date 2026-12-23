export async function handleTaskAcademyClosures(env, app, body, origin, auth, json) {
  const reply = (body, status = 200) => json(body, status, origin);
  if (app !== 'task' || !auth) return reply({ok:false,error:'업무지시서 인증이 필요합니다'},403);
  if (body.action === 'list') {
    const result = await env.DB.prepare('SELECT day FROM task_academy_closures WHERE closed=1 ORDER BY day').all();
    return reply({ok:true, days:result.results.map(row => row.day)});
  }
  if (auth.scope !== 'all') return reply({ok:false,error:'관리자만 전체 휴강을 변경할 수 있습니다'},403);
  const day = body.day;
  const time = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : NaN;
  if (body.action !== 'set' || typeof body.closed !== 'boolean' ||
      !Number.isFinite(time) || new Date(time).toISOString().slice(0,10) !== day) {
    return reply({ok:false,error:'휴강 날짜와 상태를 확인해 주세요'},400);
  }
  if (new Date(time).getUTCDay() === 0) return reply({ok:false,error:'일요일 정규수업은 전체 휴강 대상에서 제외합니다'},400);
  // 휴강은 날짜별 일정 예외다. 출결과 회차 원장에는 가짜 결석을 만들지 않는다.
  await env.DB.prepare(
    'INSERT INTO task_academy_closures(day,closed,updated_at,updated_by) VALUES(?,?,?,?) ' +
    'ON CONFLICT(day) DO UPDATE SET closed=excluded.closed,updated_at=excluded.updated_at,updated_by=excluded.updated_by ' +
    'WHERE task_academy_closures.closed<>excluded.closed'
  ).bind(day, Number(body.closed), Date.now(), String(auth.id || 'director')).run();
  return reply({ok:true, day, closed:body.closed});
}
