// Service worker: caches ONLY the terminal's static shell so the page can be
// reopened while offline. Announcement data is never cached here — it always
// comes from IndexedDB after byte-level verification in the terminal runtime.

const CACHE = 'meal-terminal-shell-v1';
const SHELL = [
  '/terminal.html',
  '/styles.css',
  '/terminal/terminal.js',
  '/terminal/manifest.webmanifest',
  '/shared/db.js',
  '/shared/render.js',
  '/shared/sanitize.js',
];
const SHELL_PATHS = new Set(SHELL);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // API + note data always go to the network; never served from this cache.
  if (url.pathname.startsWith('/api/')) return;

  // Offline app shell for the terminal document.
  if (event.request.mode === 'navigate' && url.pathname === '/terminal.html') {
    event.respondWith(
      caches.match('/terminal.html').then((hit) => hit || fetch(event.request)),
    );
    return;
  }

  // Static shell assets: cache-first, fall back to network.
  if (SHELL_PATHS.has(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((hit) => hit || fetch(event.request)),
    );
  }
});
