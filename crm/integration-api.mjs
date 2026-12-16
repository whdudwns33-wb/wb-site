// 문길·이음길은 서로 다른 전용 키로만 쓰고, 길이 헤더와 실제 스트림을 모두 검사한다.
import { hashKey } from '../shared/read-mcp.mjs';
import { apiKey } from './mcp-keys.mjs';
import { fail, isPlainObject, parseJson } from './crm-shared.mjs';

export async function authorizeWrite(db, request, owner, prefix) {
  const key = apiKey(request.headers.get('Authorization'));
  if (!key?.startsWith(prefix)) return false;
  return !!await db.prepare(`SELECT id FROM wb_mcp_keys
    WHERE token_hash=? AND owner=? AND scope='write' AND revoked_at IS NULL AND expires_at>?`)
    .bind(await hashKey(key), owner, Date.now()).first();
}

export async function readIntegrationJson(request, maxBytes, sizeMessage, invalidMessage = 'JSON 객체 한 건이 필요합니다') {
  const tooLarge = () => fail('TOO_LARGE', sizeMessage, 413);
  if (Number(request.headers.get('Content-Length')) > maxBytes) return tooLarge();
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail('MEDIA_TYPE', 'application/json이 필요합니다', 415);
  }
  if (!request.body) return fail('INVALID', invalidMessage);
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) return tooLarge();
      text += decoder.decode(value, { stream: true });
    }
    const body = parseJson(text + decoder.decode());
    if (isPlainObject(body)) return body;
  } catch {
    // 읽을 수 없는 본문은 요청 내용을 돌려주지 않고 400으로 처리한다.
  } finally {
    if (bytes > maxBytes) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return fail('INVALID', invalidMessage);
}
