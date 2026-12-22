/* Life Quest v3 service worker: explicit static allowlist only. Private API responses are NEVER cached. */
const VERSION = "lq-v3-2";
const SHELL_CACHE = `${VERSION}-shell`;
const ASSET_CACHE = `${VERSION}-assets`;
const SHELL_URLS = ["/", "/index.html", "/manifest.webmanifest", "/icon.svg"];
const SHELL_SET = new Set(SHELL_URLS);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== SHELL_CACHE && key !== ASSET_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

const putInCache = async (cacheName, request, response) => {
  if (!response || !response.ok || response.type === "opaque") return response;
  const cacheControl = (response.headers.get("cache-control") || "").toLowerCase();
  if (cacheControl.includes("no-store") || cacheControl.includes("private")) return response;
  const cache = await caches.open(cacheName);
  await cache.put(request, response.clone());
  return response;
};

const normalizedPath = (pathname) => {
  try {
    return decodeURIComponent(pathname).toLowerCase();
  } catch {
    return pathname.toLowerCase();
  }
};

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  const lowerPath = normalizedPath(url.pathname);

  // Private data (case-insensitive & decoded): always network-only, never stored in any cache.
  if (lowerPath === "/api" || lowerPath.startsWith("/api/")) {
    event.respondWith(fetch(request));
    return;
  }

  // Built content-hashed assets: cache-first, then network.
  if (lowerPath.startsWith("/assets/")) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => putInCache(ASSET_CACHE, request, response)),
      ),
    );
    return;
  }

  // Explicit static app-shell allowlist only.
  if (SHELL_SET.has(lowerPath)) {
    event.respondWith(
      fetch(request)
        .then((response) => putInCache(SHELL_CACHE, request, response))
        .catch(async () => {
          const cached = await caches.match(request);
          if (cached) return cached;
          const shell = await caches.match("/index.html");
          return shell || Response.error();
        }),
    );
    return;
  }

  // SPA navigation fallback without caching unknown paths.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        const shell = await caches.match("/index.html");
        return shell || Response.error();
      }),
    );
  }
});
