import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { config } from "@/lib/config/env";
import { fetchWithPinnedDns } from "@/lib/security/pinned-fetch";
import { isPlatformLogoUrl } from "./field-predicates";

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
type LogoCache = { url: string; until: number; image: Promise<Buffer | undefined> };
// The route saving the setting and the image route can run in separate bundles in the same process.
const server = globalThis as typeof globalThis & { __vcontrolhubPlatformLogo?: LogoCache };

function logoLocation(source: string | undefined, requestHost: string | null) {
  if (!source || !isPlatformLogoUrl(source)) return;
  if (source.startsWith("/")) return source;
  const url = new URL(source);
  if (url.host === requestHost?.toLowerCase() || url.host === URL.parse(config.app.baseUrl ?? "")?.host) {
    return "/" + url.pathname.replace(/^\/+/, "") + url.search + url.hash;
  }
  return url;
}

/** The document never waits for the external host, or discloses its URL to the browser. */
export function resolvePlatformLogo(source: string | undefined, requestHost: string | null) {
  const location = logoLocation(source, requestHost);
  if (!(location instanceof URL)) return location;
  const version = createHash("sha256").update(location.href).digest("hex").slice(0, 16);
  return `/api/public/platform-logo?v=${version}`;
}

// The browser permits same-origin and data: images. Fetch only the configured
// public image, without cookies or redirects, and return a small static icon.
async function loadPublicLogo(url: URL) {
  const response = await fetchWithPinnedDns(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(4_000) });
  const body = response.body;
  if (!body) return;
  if (!response.ok || !response.headers.get("content-type")?.toLowerCase().startsWith("image/") ||
      Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
    await body.cancel();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>)) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) return;
    chunks.push(chunk);
  }
  const sharp = (await import("sharp")).default;
  return sharp(Buffer.concat(chunks, size), { limitInputPixels: 4096 * 4096 })
    .resize(64, 64, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
}

export async function readPublicLogo(source: string | undefined, requestHost: string | null = null) {
  const location = logoLocation(source, requestHost);
  if (!(location instanceof URL)) return;
  let cached = server.__vcontrolhubPlatformLogo;
  if (!cached || cached.url !== location.href || Date.now() >= cached.until) {
    cached = { url: location.href, until: Date.now() + 60_000, image: loadPublicLogo(location).catch(() => undefined) };
    server.__vcontrolhubPlatformLogo = cached;
  }
  return cached.image;
}
