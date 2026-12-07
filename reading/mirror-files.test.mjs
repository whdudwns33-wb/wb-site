'use strict';
/* 미러 목록 검사 — 망을 타지 않는다.
   W48 사고: srccheck 가 shell-detect 를 import 하게 바뀌었는데 미러 목록에 그 파일이
   없어서, 미러의 srccheck 가 한 주 내내 옛 판이었다. 그 자리를 기계가 막는다. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FROM_READING, FROM_ELSEWHERE, DIRS } from './mirror-files.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  ok ' + name); };

t('목록의 파일이 전부 있다 — 죽은 목록은 없는 것만 못하다', () => {
  for (const f of FROM_READING) assert.ok(fs.existsSync(path.join(HERE, f)), `reading/${f} 가 없는데 목록이 가리킨다`);
  for (const { from } of FROM_ELSEWHERE) assert.ok(fs.existsSync(path.join(ROOT, from)), `${from} 가 없는데 목록이 가리킨다`);
  for (const d of DIRS) assert.ok(fs.statSync(path.join(HERE, d)).isDirectory(), `reading/${d} 가 디렉터리가 아니다`);
});

t('목록에 겹치는 이름이 없다', () => {
  const names = [...FROM_READING, ...FROM_ELSEWHERE.map(x => x.to)];
  assert.equal(new Set(names).size, names.length, '미러 뿌리에 같은 이름이 두 번 놓인다');
});

/* 여기가 핵심이다 — 올리는 코드가 상대 경로로 끌어오는 파일은 반드시 같이 올라가야 한다 */
t('올리는 코드가 import 하는 파일이 모두 목록에 있다 (W48 에 shell-detect 가 빠진 자리)', () => {
  const have = new Set(FROM_READING);
  const missing = [];
  for (const f of FROM_READING) {
    if (!/\.(mjs|cjs|js)$/.test(f)) continue;
    const src = fs.readFileSync(path.join(HERE, f), 'utf8');
    const refs = [
      ...src.matchAll(/(?:^|[^\w])(?:import|export)[^'"\n]*from\s*['"](\.\/[^'"]+)['"]/g),
      ...src.matchAll(/\bimport\s*\(\s*['"](\.\/[^'"]+)['"]\s*\)/g),
      ...src.matchAll(/\brequire\s*\(\s*['"](\.\/[^'"]+)['"]\s*\)/g),
    ].map(m => m[1].replace(/^\.\//, ''));
    for (const r of new Set(refs)) if (!have.has(r)) missing.push(`${f} → ${r}`);
  }
  assert.deepEqual(missing, [], '미러 목록에 없는 파일을 import 한다:\n        ' + missing.join('\n        '));
});

t('매니페스트가 가리키는 아이콘이 모두 목록에 있다', () => {
  const m = JSON.parse(fs.readFileSync(path.join(HERE, 'manifest.webmanifest'), 'utf8'));
  const have = new Set(FROM_READING);
  for (const i of (m.icons || [])) {
    const f = String(i.src).replace(/^\.?\//, '');
    assert.ok(have.has(f), `manifest 가 ${f} 를 가리키는데 미러 목록에 없다 — 미러의 설치 화면이 깨진다`);
  }
});

t('앱 화면이 가리키는 자산이 모두 목록에 있다', () => {
  const have = new Set([...FROM_READING, ...FROM_ELSEWHERE.map(x => x.to)]);
  for (const page of ['index.html', 'review.html', 'parent.html']) {
    const html = fs.readFileSync(path.join(HERE, page), 'utf8');
    for (const m of html.matchAll(/(?:href|src)="(\.\/[^"]+\.(?:png|svg|js|webmanifest|css))"/g)) {
      const f = m[1].replace(/^\.\//, '');
      assert.ok(have.has(f), `${page} 가 ${f} 를 가리키는데 미러 목록에 없다`);
    }
  }
});

t('루틴 문서가 이 목록을 가리킨다 — 산문 목록을 두 곳에서 관리하지 않는다', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs/진로독서-운영-소재스캔-루틴.md'), 'utf8');
  assert.ok(doc.includes('mirror-files.mjs'), '루틴 ⑥-2 가 reading/mirror-files.mjs 를 가리키지 않는다');
});

console.log(`mirror-files: ${n}개 통과`);
