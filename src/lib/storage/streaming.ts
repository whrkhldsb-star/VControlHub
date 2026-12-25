import { buildContentDisposition } from "@/lib/http/content-disposition";
import { nodeStreamToWeb } from "@/lib/http/node-to-web-stream";

export type StorageByteRange = {
  start: number;
  end: number;
  status: 200 | 206;
};

export type StorageStreamHeadersInput = {
  fileName: string;
  fileSize: number | null;
  contentType: string;
  download: boolean;
  range: StorageByteRange;
};

/** Whether a stored content type is exactly application/pdf: one media type, parameters allowed, nothing else. */
export function isExactlyPdf(contentType: string | null | undefined): boolean {
  const value = contentType ?? "";
  if (value.includes(",")) return false;
  return value.split(";", 1)[0]!.trim().toLowerCase() === "application/pdf";
}

export function parseStorageRange(rangeHeader: string | null, fileSize: number | null): StorageByteRange | Response {
  // With no verified total, ignore Range and send the whole representation without length headers.
  if (fileSize === null) return { start: 0, end: -1, status: 200 };
  if (!rangeHeader) {
    return { start: 0, end: Math.max(fileSize - 1, 0), status: 200 };
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2]) || fileSize <= 0) {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${fileSize}` } });
  }

  const [, rawStart, rawEnd] = match;
  let start: number;
  let end: number;

  if (!rawStart && rawEnd) {
    const suffixLength = Number(rawEnd);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${fileSize}` } });
    }
    start = Math.max(fileSize - suffixLength, 0);
    end = fileSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : fileSize - 1;
  }

  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= fileSize) {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${fileSize}` } });
  }

  return { start, end: Math.min(end, fileSize - 1), status: 206 };
}

export function buildStorageStreamHeaders(input: StorageStreamHeadersInput): Headers {
  const headers = new Headers();
  headers.set("content-type", input.contentType || "application/octet-stream");
  if (input.fileSize !== null) {
    headers.set("accept-ranges", "bytes");
    headers.set("content-length", String(input.range.status === 200 ? input.fileSize : input.range.end - input.range.start + 1));
  }
  headers.set("cache-control", "private, no-store");
  headers.set("content-disposition", buildContentDisposition(input.download ? "attachment" : "inline", input.fileName));
  // Neutralise stored-XSS from user-controlled file bytes. `nosniff` stops the
  // browser reinterpreting a text/octet response as HTML; the `sandbox` CSP
  // disables scripting (SVG <script>, on* handlers, javascript:) and forces a
  // unique origin when the resource is navigated to directly or framed as a
  // document — the only case where a resource's own CSP applies, so in-app
  // <img>/<video> embedding and direct media playback are unaffected. We use
  // bare `sandbox` rather than `default-src 'none'` so a directly-opened video
  // or image still renders (default-src 'none' blocks the MediaDocument fetch).
  headers.set("x-content-type-options", "nosniff");
  // Not for a PDF: the browser's own PDF viewer is blocked in a sandboxed document ("This page has been blocked by
  // Chrome"), which left the preview page's PDF frame empty. A PDF is not HTML, so it carries no markup for the sandbox
  // to neutralise; `nosniff` and the exact type above keep it from being read as anything else.
  // Exactly application/pdf (parameters aside). A prefix match also took "application/pdf, text/html", a type a
  // WebDAV PUT or an upload can store: the browser goes by the last type listed and rendered the HTML unsandboxed.
  const isPdf = isExactlyPdf(input.contentType);
  if (!input.download && !isPdf) {
    headers.set("content-security-policy", "sandbox");
  }
  if (input.fileSize !== null && input.range.status === 206) {
    headers.set("content-range", `bytes ${input.range.start}-${input.range.end}/${input.fileSize}`);
  }
  return headers;
}

export function storageStreamResponse(input: StorageStreamHeadersInput & { stream: NodeJS.ReadableStream; idleTimeoutMs?: number }): Response {
  return new Response(nodeStreamToWeb(input.stream, input.idleTimeoutMs), {
    status: input.range.status,
    headers: buildStorageStreamHeaders(input),
  });
}
