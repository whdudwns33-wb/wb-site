'use strict';
/* 지문 딥링크 생존 점검 — 운영 루틴용 (앱 코드 아님)
   사용: node reading/linkcheck.mjs
   대상: sources / videos / papers / books(url) / books.video
   유튜브는 oembed로 실제 시청 가능 여부까지 확인.
   종료 코드: 죽은 링크(bad)가 있으면 1, 없으면 0. curl 사용(프록시 환경 호환). */
import fs from 'node:fs';
import { curlGet, get } from './net-get.mjs';
import { sweep } from './sweep.mjs';
import { maintenanceNotice, maintenanceNote } from './maint-detect.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB = JSON.parse(fs.readFileSync(path.join(HERE, 'articles.json'), 'utf8'));

const items = [];
for (const a of DB.articles) {
  (a.sources || []).forEach(s => items.push({ kind: '출처', id: a.id, title: s.title, url: s.url }));
  (a.videos || []).forEach(v => items.push({ kind: '영상', id: a.id, title: v.title, url: v.url, yt: true }));
  (a.papers || []).forEach(p => items.push({ kind: '논문', id: a.id, title: p.title, url: p.url }));
  (a.books || []).forEach(b => {
    if (b.url) items.push({ kind: '책', id: a.id, title: b.title, url: b.url });
    if (b.video) items.push({ kind: '책영상', id: a.id, title: b.title, url: b.video.url, yt: true });
  });
}

/* 1차는 지금까지처럼 curl 로 빠르게 훑는다 — 프록시를 지나는 길이다. */
const curlCode = (url, secs) => curlGet(url, secs, false).then(r => r.code);

const target = (it) => it.yt
  ? 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(it.url)
  : it.url;

function verdictOf(code) {
  const n = parseInt(code, 10) || 0;
  if (n >= 200 && n < 400) return 'ok';
  if ([400, 404, 410].includes(n)) return 'bad';     // 확실한 죽은 링크
  if ([403, 418, 429].includes(n)) return 'blocked'; // 봇 차단 — 사람이 열면 정상
  return 'warn';                                     // 000(응답 없음)·5xx — 사람이 확인
}

/* 1차: 빠르게 훑는다.
 * 12초였다가 20초로 늘렸다 — 2026-12-14 에 같은 주소가 12초에 000, 40초에 200 이었다.
 * 1차가 짧으면 멀쩡한 링크가 무더기로 재확인으로 떨어지고, 그러면 아래 순차 재확인이
 * 시간 안에 끝나지 못한다. 1차를 조금 느긋하게 두는 편이 전체로는 훨씬 빠르다. */
const results = items.map(it => ({ ...it }));
await sweep(results, it => curlGet(target(it), 20, false), {
  pool: 8,
  apply: (row, got) => { row.code = got.code; row.verdict = verdictOf(got.code); },
  onProgress: (d, n) => process.stderr.write(`\r점검 중 ${d}/${n}`),
});
process.stderr.write('\n');

/* 2차: 실패한 것만 한 개씩 넉넉한 시간으로 다시.
 * 동시에 8개를 던지면 멀쩡한 정부 사이트도 타임아웃으로 000이 뜬다.
 * 그 노이즈를 매주 30건씩 보고하면 ⚠를 통째로 무시하게 되고,
 * 그때 진짜 죽은 링크가 섞여 들어간다. 그래서 재시도를 통과한 것만 보고한다. */
const needRetry = r => r.verdict !== 'ok' && r.verdict !== 'bad';
const applyGot = (row, got) => { row.code = got.code; row.verdict = verdictOf(got.code); row.via = got.via; };

/* 2차: 느긋하게 한 번 더 훑는다 (동시 3개 · 40초).
 * 길이 느린 날에는 1차에서 절반 넘게 떨어져 나온다. 그것을 전부 순차로 다시 받으면
 * 한 건에 25~50초씩 걸려 끝나지 않는다(2026-12-14 에 124건으로 실제로 그랬다).
 * 여기서 시간을 길게 주면 대부분 되살아나고, 순차로 넘어가는 것은 몇 건만 남는다.
 * net-get 을 쓰므로 curl 이 000 일 때만 프록시를 지나지 않는 길로 한 번 더 묻는다. */
const slow = results.filter(needRetry);
if (slow.length) {
  process.stderr.write(`재확인 ${slow.length}건 — 먼저 느긋하게 (동시 3 · 40초)\n`);
  const s2 = await sweep(slow, r => get(target(r), { secs: 40, tries: 1, body: false }), {
    pool: 3, budgetMs: 20 * 60 * 1000, apply: applyGot,
    onProgress: (d, n) => process.stderr.write(`\r  느긋한 재확인 ${d}/${n}`),
  });
  process.stderr.write('\n');
  if (s2.unreached) process.stderr.write(`  예산(20분) 안에 못 받은 것 ${s2.unreached}건 — 다음 단계로 넘긴다\n`);
}

/* 3차: 그래도 남은 것만 한 개씩 넉넉한 시간으로.
 * 동시에 여럿을 던지면 멀쩡한 정부 사이트도 타임아웃으로 000이 뜬다.
 * 그 노이즈를 매주 30건씩 보고하면 ⚠를 통째로 무시하게 되고,
 * 그때 진짜 죽은 링크가 섞여 들어간다. 그래서 마지막은 순차로 둔다. */
const retry = results.filter(r => needRetry(r) || r.unreached);
if (retry.length) {
  process.stderr.write(`아직 남은 ${retry.length}건 — 순차로 다시 (25초 × 2)\n`);
  retry.forEach(r => { delete r.unreached; });
  const s3 = await sweep(retry, r => get(target(r), { secs: 25, tries: 2, body: false }), {
    pool: 1, budgetMs: 30 * 60 * 1000, apply: applyGot,
    onProgress: (d, n) => process.stderr.write(`\r  순차 재확인 ${d}/${n}`),
  });
  process.stderr.write('\n');
  if (s3.unreached) process.stderr.write(`  예산(30분) 안에 못 받은 것 ${s3.unreached}건 — 보고에 「못 받음」으로 남긴다\n`);
}
const rescued = results.filter(r => r.via === 'fetch');
if (rescued.length) {
  process.stderr.write(`curl 이 막혀 다른 길로 확인한 것 ${rescued.length}건 — 링크는 살아 있다\n`);
}

/* 3차: 깨짐으로 뜬 것만 본문을 받아 본다 — 점검 안내를 404 로 내주는 누리집이 있다.
 * 2026-12-07 museum.go.kr 네 자리가 전산실 공사 안내를 404 와 함께 내줬다. 상태 코드로는
 * 「없는 페이지」와 구별되지 않고, 깨짐은 루틴에서 「대체 링크로 교체하라」는 신호다. */
const broken = results.filter(r => r.verdict === 'bad');
if (broken.length) {
  process.stderr.write(`깨짐 ${broken.length}건 — 점검 안내인지 본문을 확인합니다\n`);
  for (const r of broken) {
    const got = await get(target(r), { secs: 25, tries: 1, body: true });
    const m = maintenanceNotice(got.html);
    if (m) { r.verdict = 'warn'; r.maint = maintenanceNote(m); }
  }
  const n = broken.filter(r => r.maint).length;
  if (n) process.stderr.write(`그 가운데 ${n}건은 점검 중인 누리집이다 — 주소를 바꾸지 않는다\n`);
}

for (const r of results) {
  /* 예산 안에 끝내 받아 보지 못한 것 — 「링크가 이상하다」가 아니라 「재지 못했다」이다 */
  if (r.unreached) { r.verdict = 'warn'; r.maint = '시간 안에 다시 받지 못했습니다 — 링크 문제가 아니라 재기를 못 끝낸 것입니다'; }
}
const bad = results.filter(r => r.verdict === 'bad');
const warn = results.filter(r => r.verdict === 'warn');
const blocked = results.filter(r => r.verdict === 'blocked');
const ok = results.length - bad.length - warn.length - blocked.length;
console.log(`\n총 ${results.length}개 링크 — 정상 ${ok} · 봇 차단 ${blocked.length} · 확인 필요 ${warn.length} · 깨짐 ${bad.length}\n`);
const tag = { bad: '✕ 깨짐', warn: '⚠ 확인', blocked: '· 봇차단' };
for (const r of [...bad, ...warn, ...blocked]) {
  console.log(`[${tag[r.verdict]}] (${r.code}) ${r.kind} · ${r.id} · ${r.title}\n        ${r.url}`);
  if (r.maint) console.log(`        ${r.maint}`);
}
if (blocked.length && !bad.length && !warn.length)
  console.log('\n봇 차단은 사람이 브라우저로 열면 정상입니다 — 조치 불필요.');
if (!bad.length && !warn.length && !blocked.length) console.log('모든 링크가 정상입니다.');
process.exitCode = bad.length ? 1 : 0;
