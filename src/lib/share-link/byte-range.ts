export type ByteRange = { start: number; end: number };

/**
 * The one byte range a request asks for, "unsatisfiable" when it lies past the
 * end, or null for the whole file. A player seeks through a shared video with
 * these (S3-P2-7); the share route used to answer every one with the whole file.
 */
export function requestedShareRange(request: Request, size: number): ByteRange | "unsatisfiable" | null {
  const header = request.headers.get("range");
  // There is no validator to compare an If-Range with: such a request gets the whole file.
  if (!header || request.headers.has("if-range")) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if ((first !== null && !Number.isSafeInteger(first)) || (last !== null && !Number.isSafeInteger(last))) return null;
  if (first === null) {
    // "bytes=-N": the last N bytes.
    if (!last) return "unsatisfiable";
    return size === 0 ? "unsatisfiable" : { start: Math.max(0, size - last), end: size - 1 };
  }
  if (first >= size) return "unsatisfiable";
  if (last !== null && last < first) return null;
  return { start: first, end: last === null ? size - 1 : Math.min(last, size - 1) };
}
