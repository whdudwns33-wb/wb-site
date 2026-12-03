import { DurableObject } from 'cloudflare:workers';
import { createKoPaperStore } from './naesin-ko-paper.mjs';

export class NaesinKoPapers extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql=ctx.storage.sql;
    this.operate=createKoPaperStore((statement,...values)=>sql.exec(statement,...values).toArray());
  }

  async fetch(request) {
    const {action,args}=await request.json();
    // 한 요청 안에서 동기 SQL로 검사와 저장을 끝낸다. 두 기기의 버전을 같은 순서로 비교한다.
    return Response.json(this.operate(action,args));
  }
}
