// Swipe's service worker. It makes the site installable as an app, shows a
// notification when the server says it is your turn, and when the server
// can't be reached points to the version that doesn't need one. It caches
// nothing: the game here is live and needs its server either way.

const BACKUP = 'https://au12.github.io/swipe/';
const PATIENCE = 12_000; // a machine that is switched off doesn't refuse, it just never answers

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

const downPage = () =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Swipe</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;align-content:center;gap:16px;max-width:560px;margin:0 auto;padding:32px 24px;box-sizing:border-box;font:1.1rem/1.5 system-ui,sans-serif;background:light-dark(#e3e1da,#1a1714);color:light-dark(#1a1714,#f4efe6)}h1{margin:0;font-size:2.1rem;line-height:1.1}p{margin:0}nav{display:flex;flex-wrap:wrap;gap:12px;margin-top:8px}a{padding:12px 20px;border-radius:12px;border:2px solid currentColor;color:inherit;font-weight:700;text-decoration:none}a.go{background:#c5202a;border-color:#c5202a;color:#fff}</style></head>
<body><h1>The Swipe server isn’t answering</h1>
<p>You can still play: there is a version that needs no server, where the table runs in one player’s browser. Rooms, scores and stats from here stay here, and will be back when the server is.</p>
<nav><a class="go" href="${BACKUP}">Play without the server</a><a href="">Try again</a></nav></body></html>`,
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );

// Opening the home page or a room. Anything else (files, the admin page) is left alone.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.mode !== 'navigate') return;
  const scope = new URL(self.registration.scope).pathname;
  const path = new URL(request.url).pathname;
  if (!path.startsWith(scope) || !/^(r\/[^/]*\/?)?$/.test(path.slice(scope.length))) return;
  let timer;
  const late = new Promise((_, no) => (timer = setTimeout(() => no(new Error('no answer')), PATIENCE)));
  event.respondWith(
    Promise.race([fetch(request), late])
      // What a reverse proxy says when there is nothing behind it (52x is Cloudflare's way).
      .then((res) => ([502, 503, 504].includes(res.status) || (res.status >= 520 && res.status <= 526) ? downPage() : res), downPage)
      .finally(() => clearTimeout(timer)),
  );
});

// A push arrives encrypted from the game server by way of the browser
// vendor's push service. It is always shown: phones withdraw the permission
// from sites that receive pushes and show nothing.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Swipe';
  const options = {
    body: data.body || '',
    tag: data.tag || 'swipe', // one notification per room: a newer one replaces the older
    renotify: true,
    icon: 'icons/icon-192.png',
    badge: 'icons/badge-96.png',
    data: { url: data.url || '.', kind: data.kind || '' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Tapping it brings the game to the front: the tab or app already on that
// room if there is one, otherwise a new window opened on it.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '.', self.registration.scope);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const there = windows.find((w) => new URL(w.url).pathname === target.pathname);
      if (there) return there.focus();
      return self.clients.openWindow(target.href);
    })(),
  );
});
