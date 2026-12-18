const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function taskManagerIds(env) {
  const excluded = new Set(String(env.TASK_MANAGER_STAFF_IDS_EXCLUDE_CONFIG || '').split(',').map(id => id.trim()));
  return new Set([env.TASK_MANAGER_STAFF_IDS, env.TASK_MANAGER_STAFF_IDS_CONFIG]
    .flatMap(value => String(value || '').split(','))
    .map(id => id.trim())
    .filter(id => SAFE_ID.test(id) && !excluded.has(id)));
}
