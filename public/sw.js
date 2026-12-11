// RevletMail PWA Service Worker
const CACHE_NAME = 'revletmail-static-v5';
const STATIC_ASSETS = [
  '/offline.html',
  '/brand/revletmail-mark.svg',
  '/favicon.ico',
  '/favicon.svg',
  '/manifest.json',
];

function sanitizeNotificationUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '/mail/inbox';
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/mail/inbox';
  }
  return trimmed;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Delete only obsolete RevletMail cache versions, preserving the active static cache
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME && key.startsWith('revletmail-'))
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
        const cached = await caches.match('/offline.html');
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
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = sanitizeNotificationUrl(
    event.notification.data && event.notification.data.url
  );
  const fullTargetUrl = new URL(targetUrl, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientsArr) => {
      for (const client of clientsArr) {
        if ('focus' in client) {
          try {
            if ('navigate' in client && client.url !== fullTargetUrl) {
              await client.navigate(fullTargetUrl);
            }
          } catch {
            // Focus even if navigate is unsupported by the browser
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
