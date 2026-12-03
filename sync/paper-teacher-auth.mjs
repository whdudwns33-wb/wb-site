import { paperTeacherPinIsCurrent, staffLoginId, verifyPaperTeacherPin } from './staff-work-login.js';
import { paperTeacherManagerIsCurrent, verifyPaperTeacherManager } from './task-director.js';

export async function verifyPaperTeacher(env, id, password) {
  if (typeof id !== 'string' || id.length > 64 || typeof password !== 'string' || !password || password.length > 128) return { status: 400 };
  const loginId = staffLoginId(id);
  if (!/^wb[^\s\p{C}]{1,38}$/u.test(loginId)) return { status: 400 };
  const kind = /^\d{4}$/.test(password) ? 'teacher' : 'manager';
  const result = kind === 'teacher' ? await verifyPaperTeacherPin(env, loginId, password) : await verifyPaperTeacherManager(env, loginId, password);
  return result.status === 200 ? { ...result, kind } : result;
}

export function paperTeacherIsCurrent(env, { staffId, revision, kind } = {}) {
  if (!Number.isSafeInteger(revision)) return false;
  if (kind === 'teacher') return paperTeacherPinIsCurrent(env, staffId, revision);
  if (kind === 'manager') return paperTeacherManagerIsCurrent(env, staffId, revision);
  return false;
}
