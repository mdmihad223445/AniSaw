const CACHE = 'anisaw-v1';
const STATIC = ['/css/main.css','/css/player.css','/js/main.js','/js/player.js','/manifest.json','/img/no-poster.jpg','/img/favicon.svg'];

self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(STATIC)).catch(()=>{})); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  if (e.request.url.includes('/api/') || e.request.url.includes('/admin')) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
