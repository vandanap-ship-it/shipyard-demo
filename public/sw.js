/**
 * Shipyard Service Worker.
 *
 * Goal: make the home-screen launch of the PWA INSTANT. Without a SW,
 * each cold start fetches workspace.html + wl-bridge.js + the logo
 * from the network, which is sluggish on a phone. With this SW, the
 * app shell is served from local cache and the app is interactive in
 * milliseconds. The bridge then hydrates fresh data from /api/wl-data
 * over the network on its own schedule.
 *
 * Strategy:
 *   - CACHE on install: workspace.html, wl-bridge.js, wl-logo.png,
 *     manifest.json, and the root redirect target.
 *   - INTERCEPT fetch:
 *       App shell (HTML/JS/PNG/manifest) → cache-first, fall back to
 *         network so an updated SW can refresh on next visit.
 *       /api/wl-data/* → network ONLY (never cache live data - it'd
 *         go stale within seconds and lead to mass-loss bugs when the
 *         SW serves a cached PUT response).
 *       Other API → network-first, no cache fallback.
 *
 * Versioning:
 *   Bump CACHE_NAME whenever the SW logic changes so old caches are
 *   evicted on activation. Asset URLs are unversioned (they live at
 *   /workspace.html etc) - bumping CACHE_NAME forces a re-cache.
 */

'use strict';

// Bump the cache name to evict the v1 cache. The v1 strategy was
// cache-first for workspace.html, which delayed privacy-critical
// fixes by one reload. v2 switches workspace.html + wl-bridge.js to
// network-first so deploys land immediately; static assets (icon,
// manifest) stay cache-first.
const CACHE_NAME = 'shipyard-shell-v4-shipyard';

// The app shell - these get fetched on install and intercepted on
// every page load from the cache.
const SHELL_URLS = [
  '/workspace.html',
  '/wl-bridge.js',
  '/wl-logo.png',
  '/manifest.json',
];

// Install: pre-fetch the shell URLs into the named cache.
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      // Cache.addAll is atomic - if any url fails, the whole install
      // fails. Use Promise.allSettled so a single 404 doesn't break
      // the install on a deploy where one asset is missing.
      return Promise.allSettled(SHELL_URLS.map(function (url) {
        return cache.add(new Request(url, { cache: 'reload' }));
      }));
    }).then(function () {
      // Activate this SW immediately, replacing any old one.
      return self.skipWaiting();
    })
  );
});

// Activate: delete old caches so the new shell version is the only
// one being served.
self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key !== CACHE_NAME) return caches.delete(key);
        return null;
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

// Fetch: route based on URL.
self.addEventListener('fetch', function (event) {
  const req = event.request;
  if (req.method !== 'GET') return; // only intercept GETs

  const url = new URL(req.url);

  // ── API: never cache. Network only. ───────────────────────────
  // Caching API responses is dangerous: a cached PUT or stale GET
  // could silently overwrite fresh server state. The bridge handles
  // offline via localStorage already - no need for SW caching here.
  if (url.pathname.startsWith('/api/')) {
    // Just pass through to network. Don't intercept (browsers will
    // handle it normally including any offline errors the bridge
    // is designed to recover from).
    return;
  }

  // ── App shell: cache-first. ───────────────────────────────────
  // For workspace.html etc - serve from cache (instant), fall back
  // to network if not cached. After a successful network fetch we
  // update the cache so a deploy gets picked up on the NEXT visit
  // without holding up THIS visit (stale-while-revalidate pattern).
  const isShellAsset = SHELL_URLS.some(function (path) {
    return url.pathname === path;
  });

  if (isShellAsset || url.pathname === '/' || url.pathname === '/workspace') {
    // Split-strategy by asset type:
    //
    //   workspace.html + wl-bridge.js -> NETWORK-FIRST.
    //     These contain the privacy filter + bridge logic. A bug fix
    //     here must land on the user's screen the next time they reload,
    //     not the time after that. We try the network; only if network
    //     fails do we fall back to the cache (offline support).
    //
    //   icon + manifest -> CACHE-FIRST.
    //     Static assets. Fast first paint. Background refresh.
    const isJsShell = (url.pathname === '/workspace.html'
                    || url.pathname === '/wl-bridge.js'
                    || url.pathname === '/'
                    || url.pathname === '/workspace');

    if (isJsShell) {
      event.respondWith(
        caches.open(CACHE_NAME).then(function (cache) {
          return fetch(req).then(function (res) {
            // Cache fresh response for offline fallback next time.
            if (res && res.status === 200 && res.type === 'basic') {
              cache.put(req, res.clone()).catch(function () {});
            }
            return res;
          }).catch(function () {
            // Network failed (offline). Serve last-good cache.
            return cache.match(req);
          });
        })
      );
      return;
    }

    // Static assets: cache-first with stale-while-revalidate.
    event.respondWith(
      caches.open(CACHE_NAME).then(function (cache) {
        return cache.match(req).then(function (cached) {
          const networkFetch = fetch(req).then(function (res) {
            if (res && res.status === 200 && res.type === 'basic') {
              cache.put(req, res.clone()).catch(function () {});
            }
            return res;
          }).catch(function (err) {
            if (cached) return cached;
            throw err;
          });
          return cached || networkFetch;
        });
      })
    );
    return;
  }

  // ── Other GETs: pass through unintercepted.
  // (icons, fonts, etc. - browser HTTP cache handles them fine.)
});

// ── Web Push: show OS notification when a payload arrives ───────────
// The server (lib/web-push.ts) sends a JSON body with shape:
//   { title, body, url, tag?, icon? }
// We render an OS-level notification; on click, focus an existing tab
// or open one at the payload's url.

self.addEventListener('push', function (event) {
  if (!event.data) return;
  let payload;
  try {
    payload = event.data.json();
  } catch (e) {
    payload = { title: 'Shipyard', body: event.data.text() };
  }
  const title = payload.title || 'Shipyard';
  const options = {
    body: payload.body || '',
    icon: payload.icon || '/wl-logo.png',
    badge: payload.icon || '/wl-logo.png',
    // tag dedupes - same tag replaces the previous notification in the
    // tray (e.g. the daily digest replaces yesterday's digest).
    tag: payload.tag || undefined,
    data: { url: payload.url || '/workspace' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/workspace';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (windowClients) {
      // If a Shipyard tab is already open, focus it and navigate.
      for (var i = 0; i < windowClients.length; i++) {
        const client = windowClients[i];
        if (client.url.includes('/workspace') && 'focus' in client) {
          client.navigate(url).catch(function () {});
          return client.focus();
        }
      }
      // Otherwise open a fresh tab.
      if (self.clients.openWindow) return self.clients.openWindow(url);
    }),
  );
});
