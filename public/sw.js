/* VControlHub service worker — TR-033 PWA offline support.
 *
 * Caching strategy:
 * - Install: pre-cache only public/offline-safe assets. Protected pages are
 *   deliberately NOT pre-cached during install, because unauthenticated install
 *   fetches can cache login redirects instead of the real page.
 * - Navigation: network-only with a public /offline fallback. Authenticated
 *   HTML is never persisted in Cache Storage.
 * - Static assets: cache-first on an exact icon set.
 * - Manifest: stale-while-revalidate (cached copy served immediately,
 *   refreshed in the background).
 * - API/cross-origin/non-GET: never cache.
 */

// Keep updates separate from an older worker's shell until installation succeeds.
const CACHE_PREFIX = "vch-shell-";
const CACHE_VERSION = `${CACHE_PREFIX}v8`;
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const RUNTIME_CACHE = `${CACHE_VERSION}-runtime`;

const PRECACHE_URLS = [
  "/offline",
  "/icon-192x192.png",
  "/icon.png",
  "/manifest.webmanifest",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      // Without cookies: a worker installed while someone is signed in stored the page with their shell,
      // and any later visitor of that browser saw it offline.
      .then(precachePublicShell)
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
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== SHELL_CACHE && key !== RUNTIME_CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isApiRequest(url) {
  return url.pathname.startsWith("/api/");
}

// The exact public icon assets. A prefix match on "/icon" also matched any
// future page whose path starts with "icon"; an exact set stays bounded.
const ICON_ASSETS = new Set(["/icon.png", "/icon-192x192.png", "/apple-icon.png", "/favicon.ico"]);

function isStaticAsset(url) {
  return (
    url.pathname.startsWith("/_next/static/") ||
    ICON_ASSETS.has(url.pathname)
  );
}

function isManifest(url) {
  return url.pathname === "/manifest.webmanifest" && !url.search;
}

function mayStore(response) {
  return response.status === 200 && !response.redirected &&
    !/(?:^|,)\s*(?:private|no-store|no-cache)\b/i.test(response.headers.get("Cache-Control") || "");
}

// The guest page is server rendered, but hydrating it would still need uncached
// chunks. Keep only the localized offline article and its native navigation links.
async function offlineDocument(response) {
  const html = await response.text();
  const article = html.match(/<article data-offline-document="(zh-CN|en)">[\s\S]*?<\/article>/);
  if (!article || !response.ok || response.redirected) throw new Error("Missing public offline document");
  const title = article[0].match(/<h1[^>]*>([^<]+)<\/h1>/)?.[1] ?? "";
  return new Response(`<!doctype html><html lang="${article[1]}"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title>
    <style>
      :root { color-scheme: light dark; font: 15px/1.6 system-ui, sans-serif }
      body { margin: 0; min-height: 100dvh; display: grid; place-items: center; text-align: center }
      article { max-width: 30rem; padding: 1.5rem }
      svg { width: 2rem; height: 2rem }
      h1 { font-size: 1.6rem; margin: .25rem 0 }
      p { margin: .75rem 0 0; font-size: .9rem }
      [data-inset] { padding: .75rem; margin: 1.5rem 0; background: color-mix(in srgb, CanvasText 6%, Canvas); border-radius: .75rem }
      a { display: inline-block; margin: .25rem; padding: .75rem 1rem; border-radius: .6rem; color: inherit }
      [data-variant=primary] { background: #4649c5; color: white; text-decoration: none }
    </style></head><body>${article[0]}</body></html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    },
  });
}

async function precachePublicShell(cache) {
  await Promise.all(PRECACHE_URLS.map(async (url) => {
    const request = new Request(url, { credentials: "omit", redirect: "error" });
    if (url === "/offline") {
      await cache.put(request, await offlineDocument(await fetch(request)));
      return;
    }
    // An unavailable optional icon must not block an otherwise usable shell.
    await fetch(request).then(response => mayStore(response) && cache.put(request, response)).catch(() => undefined);
  }));
}

const MAX_RUNTIME_ENTRIES = 120;

async function putRuntimeEntry(request, response) {
  const cache = await caches.open(RUNTIME_CACHE);
  await cache.put(request, response);
  const keys = await cache.keys();
  if (keys.length > MAX_RUNTIME_ENTRIES) {
    const excess = keys.length - MAX_RUNTIME_ENTRIES;
    await Promise.all(keys.slice(0, excess).map((key) => cache.delete(key)));
  }
}

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "VCH_PWA_SKIP_WAITING") {
    event.waitUntil(self.skipWaiting());
    return;
  }
  if (data.type === "VCH_PWA_CLEAR_CACHES") {
    // Clear runtime/dynamic caches on sign-out, while preserving SHELL_CACHE
    // (which holds only the public /offline fallback page, icons, and manifest)
    // so offline navigation keeps working until the next service worker deploy.
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== SHELL_CACHE)
            .map((key) => caches.delete(key)),
        ),
      ),
    );
    return;
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Never cache API responses — they always need live data.
  if (isApiRequest(url)) return;

  // Cross-origin: pass through, no caching.
  if (url.origin !== self.location.origin) return;

  // Navigation request (page load).
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .catch(async () => {
          const offline = await caches.match("/offline", { cacheName: SHELL_CACHE });
          return offline || new Response("Offline", { status: 503, statusText: "Offline" });
        }),
    );
    return;
  }

  // Same-origin static assets: cache-first.
  if (isStaticAsset(url)) {
    if (request.headers.has("range") || request.headers.has("authorization")) return;
    const publicRequest = new Request(request.url, { credentials: "omit", redirect: "error", integrity: request.integrity });
    event.respondWith(
      caches.match(publicRequest, { cacheName: SHELL_CACHE }).then(async (precached) => {
        const cached = precached || await caches.match(publicRequest, { cacheName: RUNTIME_CACHE });
        if (cached) return cached;
        return fetch(publicRequest).then((response) => {
          if (mayStore(response)) {
            event.waitUntil(putRuntimeEntry(publicRequest, response.clone()).catch(() => undefined));
          }
          return response;
        });
      }),
    );
    return;
  }

  // Manifest: stale-while-revalidate. Serve the cached copy when present (an
  // offline install still resolves branding/icons) while a background fetch
  // (kept alive via event.waitUntil and omitting cookies) refreshes the cache
  // for the next load.
  if (isManifest(url)) {
    const refresh = fetch(new Request(request.url, { credentials: "omit", redirect: "error" }))
      .then(async (response) => {
        if (mayStore(response)) {
          const copy = response.clone();
          await caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined);
        }
        return response;
      })
      .catch(() => undefined);
    event.waitUntil(refresh);
    event.respondWith(
      caches.match(request, { cacheName: SHELL_CACHE }).then(async (cached) => {
        return cached || (await refresh) || new Response("Offline", { status: 503, statusText: "Offline" });
      }),
    );
  }
});
