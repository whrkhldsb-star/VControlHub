/**
 * The value of cookie `name` in a raw `Cookie` header (a Node `IncomingMessage`'s
 * `headers.cookie`, or a Fetch `Request`'s header): the first occurrence wins, as
 * the browser lists the most specific cookie first. A value that cannot be
 * percent-decoded is treated as absent.
 */
export function readCookieFromHeader(header: string | null | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

// eslint-disable-next-line no-restricted-syntax -- the shared one
export function readCookie(request: Request, name: string): string | null {
  return readCookieFromHeader(request.headers.get("cookie"), name);
}
