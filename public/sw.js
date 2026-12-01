// App-shell cache. Paths are relative to this file so GitHub Pages
// (/foxcrete-supply-po/) and the Express server (/) both work.
// Camera access uses getUserMedia and is never intercepted here.
const CACHE = 'foxcrete-po-v10';
const SHELL = [
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './catalog.json',
  './favicon.png',
  './icons/logo.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './vendor/html5-qrcode.min.js',
  './vendor/qrcode-generator.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  // API and uploaded photos stay on the network (Express). Do not cache them.
  if (url.pathname.includes('/api/') || url.pathname.includes('/uploads/')) return;
  // The sheet URL is configured after deploy. Always read the live file.
  if (url.pathname.endsWith('/sheets-config.json')) {
    event.respondWith(fetch(req, { cache: 'no-store' }));
    return;
  }

  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const cached = await caches.match(req);
      if (cached) return cached;
      if (req.mode === 'navigate') {
        const shell = await caches.match('./index.html');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
