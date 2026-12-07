// PrompterCam service worker — lets the app open offline and be installed.
// Pages: network first (always fresh online), cached copy offline. Icons etc.: cache first.
// Never touches /api/* or other sites (payments, fonts).
const VER = 'e40f62be3cd1', CACHE = 'pc-' + VER;
const SCOPE = new URL(self.registration.scope).pathname;
const SHELL = ['', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png', 'favicon-32.png'].map(p => SCOPE + p);

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(SHELL);
    // also keep the page that installed us (e.g. /ko/) so it opens offline
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const pages = [...new Set(wins.map(w => new URL(w.url)).filter(u => u.origin === location.origin && u.pathname.startsWith(SCOPE)).map(u => u.pathname))];
    await Promise.all(pages.map(p => c.add(p).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('pc-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  const isPage = r.mode === 'navigate' || (r.headers.get('accept') || '').includes('text/html');
  e.respondWith(isPage ? page(r, u) : asset(r));
});

async function page(r, u) {
  const c = await caches.open(CACHE);
  try {
    const res = await fetch(r);
    if (res.ok) c.put(u.pathname, res.clone());
    return res;
  } catch (err) {
    return (await c.match(u.pathname)) || (await c.match(SCOPE)) ||
      new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="background:#000;color:#fff;font:16px system-ui;padding:40px;text-align:center">Offline · 오프라인</body>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
}

async function asset(r) {
  const c = await caches.open(CACHE), hit = await c.match(r, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(r);
  if (res.ok && res.type === 'basic') c.put(r, res.clone());
  return res;
}
