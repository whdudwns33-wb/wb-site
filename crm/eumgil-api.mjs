// 이음길은 마감 결과만 보관한다. 리드·활동·HubSpot 큐를 거치지 않는다.
import CORE from './crm-core.js';
import { changesOf, fail, json } from './crm-shared.mjs';
import { authorizeWrite, readIntegrationJson } from './integration-api.mjs';

export const EUMGIL_KEY_PREFIX = 'egl_';
export const EUMGIL_KEY_OWNER = 'eumgil';
const FIELDS = ['ref', 'group', 'product', 'stage', 'amount', 'reason', 'channel', 'grade'];
const INSERT = `INSERT INTO crm_eumgil_results
  (ref,product_group,product,stage,amount,reason,channel,grade,received_at)
  VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(ref) DO NOTHING`;

function paramsOf(body) {
  if (Object.keys(body).some(k => !FIELDS.includes(k))) return null;
  const { group, product, stage, amount, reason, channel = 'unknown', grade } = body;
  const ref = Number.isSafeInteger(body.ref) ? String(body.ref) : body.ref;
  if (typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(ref)) return null;
  if (!['학원 수업', '센터 검사', '컨설팅', '유료 프로그램', '함께해요'].includes(group)) return null;
  if (typeof product !== 'string' || !product.trim() || /[\x00-\x1f]/.test(product)) return null;
  // 상품명에 붙인 이름 표기와 연락처도 원본으로 보관하지 않는다.
  if (/(?:이름|성명|학생명|보호자명|원생\s*번호|enrollId|studentName|guardianName)|(?:학생|보호자|형제)\s*[:=：]/i.test(product) ||
      /(?:^|[^가-힣])[가-힣]{2,4}\s*(?:학생|어머님|아버님|보호자|님)(?:$|[^가-힣])/.test(product) ||
      /(?:^|[^가-힣])(?!이음길|한국어|한글반|유아반|정규반|심화반|종합반)[김이박최정강조윤장임한오서신권황안송전홍유남심백배허][가-힣]{2}(?:$|[^가-힣])/.test(product)) return null;
  if ([ref, product].some(value => CORE.hasPii(value) || CORE.hasPii(value.replace(/[\s_.:()\-]/g, '')))) return null;
  if (!Number.isSafeInteger(amount) || amount < 0) return null;
  if (stage === '성사' ? reason !== '' : stage !== '미성사' || amount !== 0 || !CORE.LOST_REASONS.includes(reason)) return null;
  if (!['phone', 'visit', 'web', 'referral', 'other', 'unknown'].includes(channel)) return null;
  if (typeof grade !== 'string' || !/^(?:유아|초[1-6]|[중고][1-3]|기타)?$/.test(grade)) return null;
  return [ref, group, product, stage, amount, reason, channel, grade, Date.now()];
}

export async function handleEumgilResult(request, env) {
  try {
    if (!await authorizeWrite(env.DB, request, EUMGIL_KEY_OWNER, EUMGIL_KEY_PREFIX)) {
      return fail('AUTH', '이음길 키가 필요합니다', 401);
    }
    const body = await readIntegrationJson(request, 64000, '결과 본문은 64,000바이트까지입니다');
    if (body instanceof Response) return body;
    const params = paramsOf(body);
    if (!params) return fail('INVALID', '이음길 결과 형식을 확인하세요');
    const saved = await env.DB.prepare(INSERT).bind(...params).run();
    return json({ result: changesOf(saved) ? 'created' : 'same' });
  } catch {
    return fail('SERVER', '이음길 결과를 저장하지 못했습니다', 503);
  }
}
