const CACHE_NAME = "morning-music-v2";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./suggestions.json",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./fonts/dm-mono-400-latin-ext.woff2",
  "./fonts/dm-mono-400-latin.woff2",
  "./fonts/dm-sans-italic-latin-ext.woff2",
  "./fonts/dm-sans-italic-latin.woff2",
  "./fonts/dm-sans-latin-ext.woff2",
  "./fonts/dm-sans-latin.woff2",
  "./fonts/instrument-serif-italic-latin-ext.woff2",
  "./fonts/instrument-serif-italic-latin.woff2",
  "./fonts/instrument-serif-latin-ext.woff2",
  "./fonts/instrument-serif-latin.woff2"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key.startsWith("morning-music-") && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Never intercept Bandcamp streaming embeds
  if (url.hostname === "bandcamp.com" || url.hostname.endsWith(".bandcamp.com")) {
    return;
  }

  // Same-origin documents & JSON: network-first so daily additions appear immediately, with offline fallback
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => caches.match(request).then((cached) => cached || caches.match("./index.html")))
    );
    return;
  }

  // Album artwork: stale-while-revalidate for fast offline-ready playback browsing
  if (url.hostname === "f4.bcbits.com") {
    event.respondWith(
      caches.match(request).then((cached) => {
        const networkFetch = fetch(request)
          .then((response) => {
            if (response && (response.ok || response.type === "opaque")) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return response;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
  }
});
