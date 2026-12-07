'use strict';
/* 미러(wb-reading) 동기화 — node reading/mirror-sync.mjs <미러 체크아웃 경로> [--dry]
 *
 * 루틴 ⑥-2 를 손으로 하지 않기 위한 도구다. 올릴 파일 목록은 `mirror-files.mjs` 하나이고
 * `mirror-files.test.mjs` 가 그 목록의 닫힘(올리는 코드가 import 하는 파일이 목록에 있는가)을
 * 확인한다. 2026-12-07 까지는 목록이 루틴 문서의 산문이었고, 그래서 W48 에 shell-detect.mjs
 * 한 줄이 빠져 미러의 실사 도구가 한 주 내내 옛 판이었다.
 *
 * 복사만 한다 — 커밋·푸시는 하지 않는다. 미러는 main·gh-pages 두 브랜치가 히스토리를
 * 공유하지 않으므로(공통 조상이 없다) 각자 커밋을 받아야 하고, 그 판단은 사람이 한다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FROM_READING, FROM_ELSEWHERE, DIRS } from './mirror-files.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const dest = process.argv[2];
const dry = process.argv.includes('--dry');

if (!dest || dest.startsWith('--')) {
  console.error('쓰기: node reading/mirror-sync.mjs <미러 체크아웃 경로> [--dry]');
  process.exit(2);
}
if (!fs.existsSync(path.join(dest, '.git'))) {
  console.error(`${dest} 가 git 체크아웃이 아니다 — 미러를 먼저 클론한다`);
  process.exit(2);
}

let copied = 0, same = 0;
const put = (fromAbs, toRel) => {
  const toAbs = path.join(dest, toRel);
  if (!fs.existsSync(fromAbs)) { console.error(`없는 원본: ${fromAbs}`); process.exit(1); }
  const a = fs.readFileSync(fromAbs);
  if (fs.existsSync(toAbs) && Buffer.compare(a, fs.readFileSync(toAbs)) === 0) { same++; return; }
  if (!dry) { fs.mkdirSync(path.dirname(toAbs), { recursive: true }); fs.writeFileSync(toAbs, a); }
  copied++;
  console.log(`  ${dry ? '바뀜(복사 안 함)' : '복사'}  ${toRel}`);
};

for (const f of FROM_READING) put(path.join(HERE, f), f);
for (const { from, to } of FROM_ELSEWHERE) put(path.join(ROOT, from), to);
for (const d of DIRS) for (const f of fs.readdirSync(path.join(HERE, d))) put(path.join(HERE, d, f), path.join(d, f));

console.log(`\n바뀐 파일 ${copied}개 · 그대로 ${same}개 · 목록 ${FROM_READING.length + FROM_ELSEWHERE.length}개`);
console.log(dry ? '--dry 라 쓰지 않았다.' :
  `이제 ${dest} 에서 커밋하고 main·gh-pages 두 브랜치에 각각 푸시한다.`);
