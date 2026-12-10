/* KBD TopUp service worker — minimal: cache-first for static assets,
 * network-first for API calls. Plain JS (old-phone safe). */
var CACHE = 'kbd-topup-v1';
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
