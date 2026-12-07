import { WorkerEntrypoint } from 'cloudflare:workers';
import { paperTeacherIsCurrent, verifyPaperTeacher } from './paper-teacher-auth.mjs';

export { default } from './worker.js';

// 이 메서드는 Worker 서비스 바인딩에서만 호출할 수 있다.
export class PaperTeacherAuth extends WorkerEntrypoint {
  verify(id, password) { return verifyPaperTeacher(this.env, id, password); }
  isCurrent(identity) { return paperTeacherIsCurrent(this.env, identity); }
}
