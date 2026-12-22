// Opens the app at once from the phone's own copy, then updates that copy for next time.
// Live dock counts and searches always go to the network.
const CACHE = 'dock-to-dock';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  const ours = u.origin === location.origin && !u.pathname.endsWith('my-stops.json');
  if (e.request.method !== 'GET' || !(ours || /^(unpkg\.com|fonts\.(googleapis|gstatic)\.com)$/.test(u.hostname))) return;
  const fresh = caches.open(CACHE).then(async c => { const r = await fetch(e.request); if (r.ok) await c.put(e.request, r.clone()); return r; });
  e.waitUntil(fresh.catch(() => {}));
  e.respondWith(caches.match(e.request).then(hit => hit || fresh));
});
