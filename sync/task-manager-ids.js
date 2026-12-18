const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function excludedTaskStaffIds(env) {
  const list = String(env.TASK_STAFF_IDS_EXCLUDE || '').trim().replace(/^\[|\]$/g, '');
  return new Set(list.split(',').map(id => id.trim().replace(/^"(.*)"$/, '$1').trim()).filter(Boolean));
}

export function taskManagerIds(env) {
  const excluded = excludedTaskStaffIds(env);
  return new Set([env.TASK_MANAGER_STAFF_IDS, env.TASK_MANAGER_STAFF_IDS_CONFIG]
    .flatMap(value => String(value || '').split(','))
    .map(id => id.trim())
    .filter(id => SAFE_ID.test(id) && !excluded.has(id)));
}
