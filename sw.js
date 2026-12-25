const SHELL_CACHE = "morning-music-shell-b3cdb79c";
const ART_CACHE = "morning-music-art-v1";
const MAX_ART_ENTRIES = 50;
const SHELL_ASSETS = [
"./",
"./index.html",
"./data/index.json",
"./manifest.webmanifest",
"./icons/icon.svg",
"./icons/icon-192.png",
"./icons/icon-512.png",
"./fonts/dm-mono-400-latin-ext.woff2",
"./fonts/dm-mono-400-latin.woff2",
"./fonts/dm-sans-latin-ext.woff2",
"./fonts/dm-sans-latin.woff2",
"./fonts/instrument-serif-italic-latin-ext.woff2",
"./fonts/instrument-serif-italic-latin.woff2",
"./fonts/instrument-serif-latin-ext.woff2",
"./fonts/instrument-serif-latin.woff2"
];
const ART_HOSTS = new Set(["f4.bcbits.com", "is1-ssl.mzstatic.com"]);
async function trimCache(cacheName, maxEntries) {
const cache = await caches.open(cacheName);
const keys = await cache.keys();
if (keys.length <= maxEntries) return;
const excess = keys.length - maxEntries;
await Promise.all(keys.slice(0, excess).map((key) => cache.delete(key)));
}
self.addEventListener("install", (event) => {
event.waitUntil(
caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS))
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
.filter(
(key) =>
key.startsWith("morning-music-") &&
key !== SHELL_CACHE &&
key !== ART_CACHE
)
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
if (
url.hostname === "bandcamp.com" ||
url.hostname.endsWith(".bandcamp.com") ||
url.hostname === "embed.music.apple.com" ||
url.hostname === "audio-ssl.itunes.apple.com"
) {
return;
}
if (url.origin === self.location.origin) {
const path = url.pathname;
const isImmutable =
path.includes("/fonts/") ||
path.includes("/icons/") ||
path.includes("/vendor/") ||
path.endsWith("/manifest.webmanifest");
if (isImmutable) {
event.respondWith(
caches.match(request).then((cached) => {
if (cached) return cached;
return fetch(request).then((response) => {
if (response && response.ok) {
const copy = response.clone();
caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
}
return response;
});
})
);
return;
}
event.respondWith(
fetch(request)
.then((response) => {
if (response && response.ok) {
const copy = response.clone();
caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
}
return response;
})
.catch(() =>
caches.match(request).then((cached) => {
if (cached) return cached;
if (request.mode === "navigate") return caches.match("./index.html");
return new Response("", { status: 503, statusText: "Offline" });
})
)
);
return;
}
if (ART_HOSTS.has(url.hostname)) {
event.respondWith(
caches.open(ART_CACHE).then((cache) =>
cache.match(request).then((cached) => {
const networkFetch = fetch(request)
.then((response) => {
if (response && (response.ok || response.type === "opaque")) {
const copy = response.clone();
cache.put(request, copy).then(() => trimCache(ART_CACHE, MAX_ART_ENTRIES));
}
return response;
})
.catch(() => cached);
return cached || networkFetch;
})
)
);
}
});
