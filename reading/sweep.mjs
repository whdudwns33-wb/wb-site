'use strict';
/* 주소 여러 개를 「정해진 시간 안에」 받아 보는 자리 — 운영 점검 도구용 (앱 코드 아님)
 *
 * 왜 따로 떼어 냈나.
 *   2026-12-14(W51) 에 linkcheck 가 끝나지 않았다. 링크가 죽어서가 아니라 **재는 길이 느려서**다.
 *   그날 같은 주소가 12초에는 000, 40초에는 200 이었다. 1차 훑기(12초)가 224개 중 124개를
 *   재확인으로 떨어뜨렸고, 재확인은 거짓 000 을 피하려고 일부러 순차라서 끝날 수가 없었다.
 *   배경 실행 제한에 걸려 **아무 보고도 남기지 못한 채** 죽은 것이 가장 나쁜 자리였다.
 *
 * 그래서 이 함수가 지키는 것 두 가지.
 *   1. **시간 예산**: 예산을 넘기면 남은 것을 받지 않고 `unreached` 로 표시만 한다.
 *      점검은 늘 끝나고, 못 받은 것은 「못 받았다」로 보고된다 — 조용히 빠지지 않는다.
 *   2. **동시 개수를 부르는 쪽이 정한다**: 순차(pool=1)가 필요한 자리는 순차로 둔다.
 *      정부 누리집에 8개를 한꺼번에 던지면 멀쩡한 곳도 000 이 뜨기 때문이다.
 *
 * 받는 방법은 주입받는다(probe) — 망 없이 시험할 수 있어야 한다.
 */

/* rows 를 하나씩 probe 에 넣는다. probe 는 { code, via } 를 돌려주는 함수다.
   apply(row, got) 로 결과를 행에 적는다(판정 규칙은 부르는 쪽 몫이다).
   반환: { tried, unreached, elapsedMs } */
export async function sweep(rows, probe, opts = {}) {
  const {
    pool = 1,
    budgetMs = Infinity,
    now = () => Date.now(),
    apply = (row, got) => { row.code = got.code; row.via = got.via; },
    onProgress = null,
  } = opts;

  const t0 = now();
  let next = 0, tried = 0, unreached = 0;

  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= rows.length) return;
      const row = rows[i];
      /* 예산을 넘겼으면 **받지 않는다**. 남은 행은 표시만 해서 보고에 남긴다. */
      if (now() - t0 >= budgetMs) { row.unreached = true; unreached++; continue; }
      const got = await probe(row);
      apply(row, got);
      tried++;
      if (onProgress) onProgress(tried + unreached, rows.length);
    }
  }

  const n = Math.max(1, Math.min(pool, rows.length || 1));
  await Promise.all(Array.from({ length: n }, worker));
  return { tried, unreached, elapsedMs: now() - t0 };
}
