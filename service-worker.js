/* service-worker.js — 선택적 앱 셸 캐시.
   네트워크 우선, 실패 시 캐시. 음성 인식의 오프라인 동작이나 백그라운드 녹음을 가능하게 하지는 않는다. */
const CACHE = 'korean-caption-v2';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './audio.js',
  './stt.js',
  './minutes.js',
  './storage.js',
  './manifest.json',
  './icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(req.url, { cache: 'no-cache' }) // 브라우저 캐시의 옛 파일 대신 최신 파일을 확인한다
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
  );
});
