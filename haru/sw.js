'use strict';
/* 삼육중 및 영재원 대비 서비스 워커 — 앱 껍데기와 자체 샘플만 캐시한다. 운영 팩·문항·기록(/api/*)은 절대 캐시하지 않는다(설계안 §7-1).
   VERSION 은 build-dist.mjs 가 껍데기 파일 내용 해시로 스탬프한다 — 손으로 올리지 않는다. */
const VERSION = 'wbh-shell-dev';
const SHELL = ['./', './index.html', './strings.js', './plan.js', './mastery.js', './srs.js', './cause.js', './probe.js', './preview.js', './manifest.webmanifest', './icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('wbh-shell-') && k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  if (/^\/haru\/guide(?:\.html)?\/?$/.test(url.pathname)) return;     // 전형 안내는 최신 원문만 열고 오프라인에서 학생 홈으로 바꾸지 않는다
  if (url.pathname === '/haru/v2' || url.pathname.startsWith('/haru/v2/')) return; // 새 안내와 자산을 구 학습실 캐시로 바꾸지 않는다
  if (url.pathname.startsWith('/api/')) return;                       // 문항·기록은 네트워크만
  if (/\.json$/.test(url.pathname)) return;                            // atoms.json 도 캐시하지 않는다 — 원자 목록이 바뀌면 바로 받아야 한다
  /* 오프라인 대체는 학생 홈에만. 보호자·교사 화면(같은 /haru/ 범위)을 열 때 그 화면이 학생 홈 캐시를 덮지 않게 네트워크만 쓴다 */
  if (e.request.mode === 'navigate' && url.pathname !== '/haru/' && url.pathname !== '/haru/index.html') return;
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then((r) => { const cp = r.clone(); caches.open(VERSION).then((c) => c.put('./index.html', cp)); return r; }).catch(() => caches.match('./index.html')));
    return;
  }
  e.respondWith(caches.match(e.request).then((m) => m || fetch(e.request).then((r) => { const cp = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, cp)); return r; })));
});
