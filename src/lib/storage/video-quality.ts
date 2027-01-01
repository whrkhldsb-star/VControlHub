import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createLimiter } from "@/lib/concurrency/limiter";
import { apiError } from "@/lib/http/api-error";
import { apiCopy } from "@/lib/i18n/api-copy";
import { isVideoRendition, type VideoRendition } from "./video-rendition";
import { transcodeVideo, VIDEO_SEGMENT_SECONDS } from "./video-transcode";

type OpenOriginal = (sourceRequest: Request) => Promise<Response>;
const withEncoder = createLimiter(2);
let pending = 0;
const MAX_SEGMENTS = 10_800;
const privateHeaders = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
};

function playlist(request: URL, duration: number, quality: VideoRendition) {
  const count = Math.ceil(duration / VIDEO_SEGMENT_SECONDS);
  const query = new URLSearchParams({ quality });
  // Folder shares resolve their public "file" to a private "path" on the server.
  const child = /\/files\/?$/.test(request.pathname) && request.searchParams.has("file");
  for (const key of child ? ["file", "inline"] : ["nodeId", "path", "inline"]) {
    const value = request.searchParams.get(key);
    if (value !== null) query.set(key, value);
  }
  // Keep the path implicit. Share tokens stay out of the manifest and an
  // untrusted Host header can never direct the player to another origin.
  const prefix = "?" + query.toString() + "&segment=";
  if (!Number.isFinite(duration) || duration <= 0 || count > MAX_SEGMENTS || count * (prefix.length + 32) > 4 * 1024 ** 2) {
    return unavailable();
  }
  const lines = [
    "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-TARGETDURATION:" + VIDEO_SEGMENT_SECONDS, "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-INDEPENDENT-SEGMENTS",
  ];
  for (let index = 0; index < count; index++) {
    const seconds = Math.min(VIDEO_SEGMENT_SECONDS, duration - index * VIDEO_SEGMENT_SECONDS);
    lines.push(`#EXTINF:${seconds.toFixed(6)},`, prefix + index);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return new Response(lines.join("\n"), {
    headers: { ...privateHeaders, "content-type": "application/vnd.apple.mpegurl" },
  });
}

function unavailable() {
  return apiError({ code: "EXTERNAL_SERVICE_ERROR", status: 502, message: apiCopy("apiCopy.failed.to.read.media.b0e4a112") });
}

function sourceRequest(url: URL, range: string, signal: AbortSignal) {
  const source = new URL(url);
  source.searchParams.delete("quality");
  source.searchParams.delete("segment");
  return new Request(source, { headers: { range }, signal });
}

function validSource(response: Response, range: string, size: number) {
  const interval = /^bytes=(\d+)-(\d*)$/.exec(range);
  if (!interval || response.status !== 206 || !response.body || !Number.isSafeInteger(size) || size <= 0) return false;
  const start = Number(interval[1]);
  const end = interval[2] ? Math.min(size - 1, Number(interval[2])) : size - 1;
  return start <= end && response.headers.get("content-range") === `bytes ${start}-${end}/${size}`
    && Number(response.headers.get("content-length")) === end - start + 1
    && /^video\/[\w.+-]+(?:;|$)/i.test(response.headers.get("content-type") ?? "");
}

// FFmpeg seeks between the container index and frames. Expose just this
// authorized reader on a one-use loopback address, never a filesystem path,
// the public share link, a session cookie or a user-provided upstream URL.
async function encode(url: URL, open: OpenOriginal, quality: VideoRendition, segment: number | null, signal: AbortSignal) {
  const initialRange = "bytes=0-";
  const first = await open(sourceRequest(url, initialRange, signal));
  if (!first.ok) return first;
  const size = Number(first.headers.get("content-length"));
  if (!validSource(first, initialRange, size)) {
    await first.body?.cancel().catch(() => {});
    return unavailable();
  }

  const path = "/" + randomUUID();
  let initial: Response | undefined = first;
  const stopped = new AbortController();
  const lifetime = AbortSignal.any([signal, stopped.signal]);
  const active = new Set<Promise<void>>();
  let reads = 0;
  async function serveRange(range: string, out: ServerResponse) {
    const closed = new AbortController();
    out.once("close", () => closed.abort());
    const reading = AbortSignal.any([lifetime, closed.signal]);
    let source: Response;
    if (initial && range === initialRange) {
      source = initial;
      initial = undefined;
    } else {
      source = await open(sourceRequest(url, range, reading));
    }
    if (reading.aborted || !validSource(source, range, size)) {
      await source.body?.cancel().catch(() => {});
      out.writeHead(416).end();
      return;
    }
    out.writeHead(206, {
      "accept-ranges": "bytes", "content-range": source.headers.get("content-range")!,
      "content-length": source.headers.get("content-length")!, "content-type": "application/octet-stream",
    });
    const body = source.body as import("node:stream/web").ReadableStream<Uint8Array>;
    await pipeline(Readable.fromWeb(body), out, { signal: reading });
  }
  const bridge = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== path || req.socket.remoteAddress !== "127.0.0.1" || lifetime.aborted) {
      res.writeHead(404).end();
      return;
    }
    const range = req.headers.range ?? initialRange;
    if (++reads > 64 || !/^bytes=\d{1,16}-\d{0,16}$/.test(range)) {
      res.writeHead(416).end();
      return;
    }
    const read = serveRange(range, res).catch(() => { res.destroy(); });
    active.add(read);
    void read.then(() => active.delete(read));
  });
  try {
    signal.throwIfAborted();
    bridge.listen(0, "127.0.0.1");
    await once(bridge, "listening");
    signal.throwIfAborted();
    const address = bridge.address();
    if (!address || typeof address === "string") return unavailable();
    const result = await transcodeVideo({ url: `http://127.0.0.1:${address.port}${path}`, quality, segment, signal });
    signal.throwIfAborted();
    if (typeof result === "number") return playlist(url, result, quality);
    return new Response(new Uint8Array(result), {
      headers: { ...privateHeaders, "content-type": "video/mp2t", "content-length": String(result.length) },
    });
  } catch {
    return unavailable();
  } finally {
    stopped.abort();
    bridge.close();
    bridge.closeAllConnections();
    await initial?.body?.cancel().catch(() => {});
    // Readers can still be opening an SFTP session when the player seeks away.
    // Let them close before the caller releases its file lock.
    await Promise.allSettled(active);
  }
}

/** Keep original streams and downloads on their normal byte-range path. */
export async function serveVideoQuality(request: Request, openOriginal: OpenOriginal): Promise<Response> {
  const url = new URL(request.url);
  const query = url.searchParams;
  if (!query.has("quality") || ["1", "true"].includes(query.get("download") ?? "") || request.method !== "GET") {
    return openOriginal(request);
  }
  const quality = query.get("quality");
  const raw = query.get("segment");
  if (query.getAll("quality").length !== 1 || !isVideoRendition(quality) || query.getAll("segment").length > 1 ||
      (raw !== null && (!/^(0|[1-9]\d{0,4})$/.test(raw) || Number(raw) >= MAX_SEGMENTS))) {
    return apiError({ code: "VALIDATION_FAILED", status: 400, message: apiCopy("apiCopy.invalid.input.parameter.d64ebcd8") });
  }
  if (pending >= 6) {
    const busy = apiError({ code: "RATE_LIMITED", status: 429, message: apiCopy("apiCopy.request.tooManyRequests") });
    busy.headers.set("retry-after", "3");
    return busy;
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]);
  pending++;
  try {
    return await withEncoder(() => signal.aborted ? Promise.resolve(unavailable()) :
      encode(url, openOriginal, quality, raw === null ? null : Number(raw), signal));
  } finally { pending--; }
}
