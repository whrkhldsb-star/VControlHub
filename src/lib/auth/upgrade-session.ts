import { readCookieFromHeader } from "@/lib/http/request-cookie";
import { readPrefixedCookie } from "./cookie-prefix";
import { getSessionCookieName } from "./session";

/**
 * The session cookie a WebSocket upgrade request carries, the `__Host-` one first, or null. The terminal, RDP and
 * notification sockets read it here; none takes a session from the query string, which logs and history keep.
 */
export function sessionTokenFromUpgrade(request: { headers: { cookie?: string } }): string | null {
  return readPrefixedCookie((name) => readCookieFromHeader(request.headers.cookie, name), getSessionCookieName())?.trim() || null;
}
