const CACHE_NAME = 'clearbudget-pwa-v26';
const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
];
const ASSETS = [
  ...CORE_ASSETS,
  './spreadsheet-import.js',
  './plaid-client.js',
  './cloud-sync.js',
  './manifest.webmanifest',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          ASSETS.map((url) =>
            fetch(url, { cache: 'reload' })
              .then((res) => {
                if (res && res.ok) return cache.put(url, res);
                if (CORE_ASSETS.includes(url)) throw new Error(`Failed to cache ${url}`);
                return null;
              })
              .catch((err) => {
                if (CORE_ASSETS.includes(url)) throw err;
                return null;
              })
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function matchCached(request) {
  return caches.match(request, { ignoreSearch: true }).then((cached) => {
    if (cached) return cached;
    if (request.mode === 'navigate') {
      return caches.match('./index.html', { ignoreSearch: true })
        .then((idx) => idx || caches.match('./', { ignoreSearch: true }));
    }
    return undefined;
  });
}

// Stale-while-revalidate: serve cached app shell immediately so the app opens
// reliably offline or on weak cellular, while updating the cache in the background.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const networkUpdate = fetch(event.request, { cache: 'no-cache' })
    .then((response) => {
      if (response && response.status === 200) {
        const clone = response.clone();
        const cacheKey = url.pathname + '';
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(event.request, clone.clone());
          if (url.search) cache.put(cacheKey, clone);
        });
      }
      return response;
    })
    .catch(() => null);

  event.respondWith(
    matchCached(event.request).then((cached) => {
      if (cached) {
        event.waitUntil(networkUpdate);
        return cached;
      }
      return networkUpdate.then((response) => {
        if (response) return response;
        if (event.request.mode === 'navigate') {
          return caches.match('./index.html', { ignoreSearch: true })
            .then((idx) => idx || caches.match('./', { ignoreSearch: true }));
        }
        return Response.error();
      });
    })
  );
});
