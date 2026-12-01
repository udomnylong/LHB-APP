// LHB HR System — Service Worker v1.0
// Handles caching for offline PWA support

const CACHE_NAME = 'lhb-app-v6';
const CACHE_URLS = [
  '/LHB-APP/hr-system.html',
  '/LHB-APP/food-scan.html',
  '/LHB-APP/staff-portal.html',
  '/LHB-APP/manifest.json',
  '/LHB-APP/manifest-staff.json',
  '/LHB-APP/icon-staff-192.png',
  '/LHB-APP/icon-staff-512.png',
];

// Install — cache core files
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      console.log('[SW] Caching core files');
      return cache.addAll(CACHE_URLS).catch(err => {
        console.warn('[SW] Cache failed:', err);
      });
    })
  );
  self.skipWaiting();
});

// Activate — clean old caches
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// Fetch — network first, cache fallback (same-origin GET page/static files only)
self.addEventListener('fetch', event => {
  const req = event.request;

  // Never intercept writes (check-in/out POSTs, etc.) or any cross-origin request
  // (Cloud Run API, Apps Script, Google, Telegram, CDNs). Intercepting the check-in
  // POST meant a brief network drop surfaced as "FetchEvent.respondWith received an
  // error: Returned response is null" because a POST can never be served from cache,
  // and API GETs were being cached needlessly.
  if (req.method !== 'GET') return;
  if (new URL(req.url).origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then(response => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(req, clone)).catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: req.mode === 'navigate' });
        if (cached) return cached;
        if (req.mode === 'navigate') {
          const page = await caches.match(new URL(req.url).pathname.includes('staff-portal')
            ? '/LHB-APP/staff-portal.html' : '/LHB-APP/hr-system.html');
          if (page) return page;
        }
        // Always resolve to a real Response — never null/undefined.
        return new Response('Offline — សូមពិនិត្យ Internet', {
          status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      })
  );
});

// Push notification support (future)
self.addEventListener('push', event => {
  if (!event.data) return;
  const data = event.data.json();
  self.registration.showNotification(data.title || 'LHB HR', {
    body: data.body || '',
    icon: '/LHB-APP/icon-192.png',
    badge: '/LHB-APP/icon-192.png',
    tag: 'lhb-hr-notification',
  });
});
