import type { Readable } from "node:stream";

import { buildContentDisposition } from "@/lib/http/content-disposition";
import { guessContentType } from "@/lib/http/mime-types";
import { nodeStreamToWeb } from "@/lib/http/node-to-web-stream";
import type { ByteRange } from "./byte-range";
import { sharePreviewContentType } from "./preview";
import { recordShareTraffic } from "./access-logs";

/** Measure bytes handed to the HTTP consumer, including an interrupted archive
 * of unknown length. Do not prefetch or buffer the file just for accounting. */
export function measureShareResponse(response: Response, access: {
  shareLinkId: string; receipt?: string; ip: string | null; userAgent?: string;
}) {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let bytesSent = BigInt(0);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    void recordShareTraffic({ ...access, bytesSent });
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (finished) return;
        if (part.done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(part.value);
          bytesSent += BigInt(part.value.byteLength);
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

type FileHeaderInput = {
  size?: number;
  fileName: string;
  inline?: boolean;
  range?: ByteRange | null;
  preview?: boolean;
};

export function fileHeaders(input: FileHeaderInput) {
  const headers = new Headers();
  // Both kinds of link use the player's media types. Only preview-only links turn text-like files into plain text.
  const previewType = input.inline ? sharePreviewContentType(input.fileName) : null;
  const contentType = previewType && (input.preview || !previewType.startsWith("text/")) ? previewType : guessContentType(input.fileName);
  headers.set("content-type", contentType);
  if (input.size !== undefined) {
    headers.set("accept-ranges", "bytes");
    if (input.range) {
      headers.set("content-length", String(input.range.end - input.range.start + 1));
      headers.set("content-range", `bytes ${input.range.start}-${input.range.end}/${input.size}`);
    } else headers.set("content-length", String(input.size));
  }
  headers.set("cache-control", "private, no-store");
  // Never execute shared HTML/SVG/other active documents on the application's origin.
  const safeInline = input.inline && /^(?:image\/(?:png|jpeg|gif|webp|avif)|audio\/[\w.+-]+|video\/[\w.+-]+|text\/plain|application\/pdf)$/.test(contentType.split(';')[0]!.trim());
  headers.set("x-content-type-options", "nosniff");
  // Same rule as storage/streaming.ts: `default-src 'none'` blanks a
  // directly opened image/video (the MediaDocument's own fetch is blocked), and a
  // sandboxed document blocks the browser's PDF viewer. Inline media keeps the
  // bare sandbox; a PDF keeps only the framing rule; everything else stays locked.
  const inlinePdf = safeInline && /^application\/pdf\b/i.test(contentType);
  headers.set(
    "content-security-policy",
    !safeInline ? "sandbox; default-src 'none'; frame-ancestors 'none'" : inlinePdf ? "frame-ancestors 'none'" : "sandbox; frame-ancestors 'none'",
  );
  headers.set("referrer-policy", "no-referrer");
  headers.set("content-disposition", buildContentDisposition(safeInline ? "inline" : "attachment", input.fileName));
  return headers;
}

export function fileResponse(stream: Readable, input: FileHeaderInput & { size: number }, idleTimeoutMs?: number) {
  return new Response(nodeStreamToWeb(stream, idleTimeoutMs), { status: input.range ? 206 : 200, headers: fileHeaders(input) });
}

export function rangeNotSatisfiable(size: number) {
  return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}`, "accept-ranges": "bytes", "cache-control": "private, no-store" } });
}
