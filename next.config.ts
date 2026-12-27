import type { NextConfig } from "next";

/**
 * Next buffers every request body the proxy (src/proxy.ts) runs on and hands
 * the route only this many bytes of it — 10 MB when unset — while the request
 * carries on as if nothing happened. Routes behind the proxy read up to
 * 32 MiB (AI chat with attachments, configuration import) and 21 MiB (image
 * upload), so with the default their own limits were never reached: a larger
 * body arrived cut short and failed as "not valid JSON" or "Failed to parse
 * body as FormData". Keep this equal to PROXY_CLIENT_MAX_BODY_BYTES in
 * src/lib/http/proxy-body-limit.ts (this file is compiled on its own and
 * cannot import it; a test compares the two). Bodies that may be larger are
 * left out of the proxy instead, see `config.matcher` there.
 */
const PROXY_CLIENT_MAX_BODY_BYTES = 34 * 1024 * 1024;

const nextConfig: NextConfig = {
  experimental: {
    proxyClientMaxBodySize: PROXY_CLIENT_MAX_BODY_BYTES,
    // Compile the server, the proxy and the browser one after the other in processes of their own, as Next does
    // by itself as long as there is no `webpack` setting.
    webpackBuildWorker: true,
  },
  // Every build starts afresh. With webpack's cache of the last build on disk the next one needed twice the memory
  // (4.2 GB instead of 1.9 GB, more than a build is given), took no less time, and left two gigabytes more behind.
  webpack: (config, { dev }) => {
    if (!dev) config.cache = false;
    return config;
  },
  // Installers build inside an existing checkout. Its outer lockfile belongs to the previous release.
  outputFileTracingRoot: process.cwd(),
  turbopack: { root: process.cwd() },
  // Only the disposable browser and DAST copies on Actions reuse the same commit's mandatory Next build type gate.
  typescript: {
    tsconfigPath: "tsconfig.build.json",
    ignoreBuildErrors: process.env.GITHUB_ACTIONS === "true"
      && (process.env.GITHUB_JOB === "browser" || process.env.GITHUB_JOB === "dast-baseline")
      && process.env.VCONTROLHUB_CI_BROWSER_BUILD === "1",
  },
  // Do not announce the framework in every response ("X-Powered-By: Next.js").
  poweredByHeader: false,
  // Disable streaming metadata for this SSR-heavy admin console
  htmlLimitedBots: /.*/,
  // Keep native SSH-related packages outside Next's server bundles.
  serverExternalPackages: ["bcrypt", "ssh2", "ppk-to-openssh"],
  // The dev server binds the loopback interface, but browsers may address it
  // as 127.0.0.1 or ::1 (e.g. DATABASE_URL-style URLs, bookmarked hosts).
  // Without this allowlist Next 16 blocks the HMR websocket as a "cross-origin
  // dev resource" request, which stalls client hydration: pages render their
  // SSR HTML but never become interactive and client-side fetches never fire.
  allowedDevOrigins: ["127.0.0.1", "localhost", "::1"],
  // Per-package tree-shake hints (lucide-react removed — project uses inline SVG icons now).
  // Image optimization configuration
  images: {
    // Restrict remote image optimization to same-origin only.
    // Allowing arbitrary hostnames ("**") creates an SSRF vector via
    // /_next/image?url=https://internal-service/...
    remotePatterns: [],
    // Application routes can serve revocable images (including signed shares).
    // The optimizer's independent public cache cannot recheck their visibility.
    localPatterns: [{ pathname: "/_next/static/media/**", search: "" }],
    minimumCacheTTL: 3600,
  },
  // Performance: enable gzip/brotli compression
  compress: true,
  // Custom production server (src/server.ts) attaches WebSocket handlers and
  // command-maintenance workers directly. It intentionally runs against the
  // full Next.js app output instead of .next/standalone/server.js, so do not
  // enable output: "standalone" here; Next.js warns at runtime when custom
  // servers call next({ dev: false }) with standalone output enabled.
  // Add cache headers that differ from Next.js defaults. Hashed files under
  // /_next/static already receive immutable caching from Next.js itself.
  // API responses are per user and per customer: the browser's HTTP cache is keyed on the URL
  // alone, so a "private, max-age" copy outlives a customer switch or a sign-in as someone else
  // (a platform administrator switching customer kept seeing the previous customer's tickets and
  // notifications for up to 30 s). They get no max-age here; routes set their own headers.
  async headers() {
    return [
      {
        // Service worker must be served with the correct
        // Content-Type and Cache-Control so the browser can pick it up
        // and the user always receives the latest version on next visit.
        source: "/sw.js",
        headers: [
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      {
        // PWA web manifest — must be served as webmanifest
        // so browsers can read it without a 404 or wrong-type fallback.
        source: "/manifest.webmanifest",
        headers: [
          { key: "Content-Type", value: "application/manifest+json; charset=utf-8" },
          { key: "Cache-Control", value: "public, max-age=3600" },
        ],
      },
    ];
  },
};

export default nextConfig;
