// Revlet PWA Service Worker
const CACHE_NAME = 'revlet-static-v1';
const STATIC_ASSETS = [
  '/offline.html',
  '/offline-reconnect.js',
  '/brand/revlet-mark.svg',
  '/favicon.ico',
  '/favicon.svg',
  '/manifest.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Preserve the active static cache.
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME && (key.startsWith('revlet-static-') || key === 'revletmail-static-v5'))
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Serve branded offline fallback ONLY when a page navigation fails offline;
  // never cache authenticated HTML, API responses, or Next data payloads.
  if (
    event.request.mode === 'navigate' ||
    event.request.headers.get('accept')?.includes('text/html')
  ) {
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/_next/data/')) {
      return;
    }
    event.respondWith(
      fetch(event.request).catch(async () => {
        const cached = await caches.match('/offline.html', { cacheName: CACHE_NAME });
        return cached || Response.error();
      })
    );
    return;
  }

  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/_next/data/')) {
    return;
  }

  // Only serve pre-cached static shell icons/manifest from Cache Storage
  if (!STATIC_ASSETS.includes(url.pathname)) {
    return;
  }

  event.respondWith(
    caches.match(event.request, { cacheName: CACHE_NAME }).then((cached) => cached || fetch(event.request))
  );
});
