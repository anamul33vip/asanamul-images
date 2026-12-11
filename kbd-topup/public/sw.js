/* KBD TopUp service worker v5 — network-first for PAGES (login/register must
 * never go stale), cache-first for static assets, network-only for API.
 * v5: compare pass 5 (profile drawer, real bn/en toggle, refer + video task,
 * pay cancel, coin rate 500) — cache bump so phones drop the old JS/CSS/pages.
 * v4: mobile header fit (logo 8rem + flex safety net at <=640px) — cache bump
 * so phones drop the old CSS/JS that clipped the wallet pill. v3: manifest/
 * icon fix (PNG 192+512, scope/start_url "/"). Plain JS (old-phone safe). */
var CACHE = 'kbd-topup-v5';
var STATIC_RE = /\.(html|css|js|png|jpg|jpeg|webp|svg|ico|woff2|json)$/;
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return c.addAll(['/index.html', '/style.css', '/app.js', '/manifest.webmanifest']);
  }).catch(function () {}));
  self.skipWaiting();
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.map(function (k) {
      if (k !== CACHE) { return caches.delete(k); }
      return null;
    }));
  }));
  self.clients.claim();
});
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') { return; }
  var url = e.request.url;
  if (url.indexOf('/api/') !== -1) { return; } /* API: always network */
  if (e.request.mode === 'navigate' || /\.html($|\?)/.test(url)) {
    /* Pages: network-first, so a new login button never hides behind cache */
    e.respondWith(fetch(e.request).then(function (r) {
      if (r && r.status === 200) {
        var copy = r.clone();
        caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
      }
      return r;
    }).catch(function () { return caches.match(e.request); }));
    return;
  }
  e.respondWith(caches.match(e.request).then(function (cached) {
    var net = fetch(e.request).then(function (r) {
      if (r && r.status === 200 && STATIC_RE.test(url)) {
        var copy = r.clone();
        caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
      }
      return r;
    }).catch(function () { return cached; });
    return cached || net;
  }));
});
