// Caches the app shell only. Audio, API calls, triggers and WebSockets always go to the network.
const CACHE = 'announcer-shell-v1';
const SHELL = ['/', '/app.js', '/live-worklet.js', '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png'];
const NEVER_CACHE = ['/api/', '/media/', '/ws/', '/t/', '/manifest.webmanifest', '/healthz'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin) return;
  if (NEVER_CACHE.some((prefix) => url.pathname.startsWith(prefix))) return;
  const isShell = request.mode === 'navigate' || SHELL.includes(url.pathname);
  if (!isShell) return;
  // Network first so updates show up immediately; the cache is only an offline fallback.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request).then((hit) => hit || caches.match('/'))),
  );
});
