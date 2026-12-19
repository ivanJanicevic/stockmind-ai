// Service worker: caches the app shell only (index.html, the hashed build
// assets, manifest and icons), so the installed app opens offline (E12-T1).
// API responses are never cached: data always needs a connection, and the
// app shows a "you're offline" banner. The install prompt is handled in the
// page (src/owner/install.ts); push is E12-T3.
const CACHE = 'stockmind-shell-v2';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];

// The build assets index.html loads, so the first offline start already has
// them, not only after a second visit.
const shellAssets = () =>
  fetch('/index.html', { cache: 'no-cache' })
    .then((response) => response.text())
    .then((html) => [...new Set(html.match(/\/assets\/[^"'\s>]+/g) || [])])
    .catch(() => []);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => shellAssets().then((assets) => cache.addAll([...SHELL, ...assets])))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // Pages: network first, the cached shell when offline.
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.match('/index.html')));
    return;
  }

  // Build assets carry content hashes in their names, so cache first is safe.
  if (url.pathname.startsWith('/assets/') || SHELL.includes(url.pathname)) {
    event.respondWith(
      caches.match(request).then(
        (hit) =>
          hit ||
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone();
              caches.open(CACHE).then((cache) => cache.put(request, copy));
            }
            return response;
          })
      )
    );
  }
});
