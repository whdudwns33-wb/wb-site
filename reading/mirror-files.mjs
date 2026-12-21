'use strict';
/* 미러(wb-reading)에 올리는 파일 목록 — 루틴 ⑥-2 의 정본.
 *
 * 2026-12-07 에 미러를 열어 보니 `shell-detect.mjs` 가 없었다. W48 에 srccheck 가
 * 그것을 import 하도록 고쳤는데 **미러에는 파일을 넣지 않았다.** 목록이 루틴 문서의
 * 산문으로만 적혀 있었고, 사람이 매주 눈으로 옮기다 한 줄을 빠뜨린 것이다. 미러의
 * srccheck 는 그래서 한 주 내내 옛 판이었다(껍데기 탐지 없이).
 *
 * 그래서 목록을 기계가 읽는 자리로 옮기고, **올리는 도구가 import 하는 파일이 목록에
 * 들어 있는지**를 검사가 확인한다(mirror-files.test.mjs). 다음에 모듈을 하나 더
 * 쪼개면 검사가 먼저 막는다.
 *
 * 미러는 reading/ 의 **고른 일부**이고 저장소 뿌리에 평평하게 놓인다. 그래서 상대
 * import 경로가 그대로 맞는다 — 디렉터리를 만들지 않는다.
 */

/* reading/ 에서 그대로 가져가는 것 */
export const FROM_READING = [
  /* 콘텐츠 — 앱이 실제로 읽는 분할본까지 (build-split 산출물은 커밋한다) */
  'articles.json', 'articles-L1.json', 'articles-L2.json', 'articles-L3.json', 'articles-L4.json',
  'hanja.json', 'version.json',
  /* 화면 */
  'index.html', 'review.html', 'parent.html', 'sw.js', 'manifest.webmanifest',
  '_headers',
  /* 앱 아이콘 — 매니페스트가 가리킨다. 빠지면 설치 화면이 깨진다 */
  'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png',
  /* 끊어 읽기·분할 도구 */
  'build-split.mjs', 'chunk.mjs', 'chunk-rules.test.mjs', 'chunk-baseline.json', 'fix-long.mjs', 'long-cuts.json',
  /* 검사 */
  'content.test.cjs', 'split.test.cjs', 'draft-check.js', 'draft-check.test.cjs', 'draft-validate.mjs',
  /* 실사 도구와 그것이 쓰는 모듈 */
  'extract-source.mjs', 'extract-source.test.mjs',
  'linkcheck.mjs', 'srccheck.mjs',
  'net-get.mjs', 'net-get.test.mjs',
  'shell-detect.mjs', 'shell-detect.test.mjs',
  'maint-detect.mjs', 'maint-detect.test.mjs',
  'sweep.mjs', 'sweep.test.mjs',
  'level-diff.mjs', 'level-diff.test.mjs',
];

/* reading/ 밖에서 와서 미러 뿌리에 다른 이름·자리로 놓이는 것 */
export const FROM_ELSEWHERE = [
  { from: 'shared/voice.js', to: 'voice.js' },          // 들으며 읽기 — 빠지면 미러에서 소리가 안 난다
  { from: 'docs/의미단위-끊어읽기-규격.md', to: '의미단위-끊어읽기-규격.md' },
];

/* 디렉터리째 옮기는 것. 지금은 없다 —
   미러의 `poster/`(poster.html·pdf·png)는 **미러에만 있는 자료**이고 본체에서 옮기는 것이
   아니다. 동기화가 건드리면 안 된다. */
export const DIRS = [];
