// Offline cache: app shell, network-first so updates arrive when online.
const CACHE = 'erg-v8';
const SHELL = ['./', 'index.html', 'css/app.css', 'js/app.js', 'js/ftms.js', 'js/workout.js', 'js/player.js', 'js/ble-web.js', 'js/fit.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'plan.json'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request).then((r) => { if (r.ok && new URL(e.request.url).origin === location.origin) { const c = r.clone(); caches.open(CACHE).then((ca) => ca.put(e.request, c)); } return r; })
    .catch(() => caches.match(e.request)));
});
