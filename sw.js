/* Keeps the app usable if Wi-Fi drops overnight. Fresh files win when online. */
const CACHE = 'sound-detector-v2';
const FILES = ['./', 'index.html', 'style.css', 'js/core.js', 'js/worklet.js', 'js/schedule.js',
  'js/audio.js', 'js/app.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('sound-detector-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(e.request, { ignoreSearch: true });
    const fresh = fetch(e.request, { cache: 'no-cache' }).then((res) => {
      if (res.ok) e.waitUntil(cache.put(e.request, res.clone()));
      return res;
    });
    if (!cached) return fresh;
    const slow = new Promise((r) => setTimeout(r, 3000, cached)); // weak Wi-Fi: do not hang
    return Promise.race([fresh, slow]).catch(() => cached);
  })());
});
