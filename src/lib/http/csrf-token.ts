/**
 * Reads the JS-visible token sent by the HTTP client for double-submit CSRF.
 *
 * Do not add `HttpOnly` to the `csrf_token` cookie. The server sets a random token at login
 * (SameSite=Lax, Secure over HTTPS); the browser reads it here and echoes it in `X-CSRF-Token`
 * on every state-changing request, and `src/proxy.ts` (or the route itself where the proxy does
 * not run) compares cookie and header. `HttpOnly` would hide the cookie from `document.cookie`
 * and break every POST/PUT/PATCH/DELETE. Identity travels in the separate `session` cookie,
 * which is HttpOnly, so the token alone lets an attacker impersonate nobody. Changing these
 * flags means redesigning the CSRF strategy (e.g. synchronizer tokens in server-rendered forms).
 */
export function getCsrfTokenFromCookie(): string | null {
  if (typeof document === "undefined") return null;
  const parts = document.cookie.split(";").map((value) => value.trim());
  // Prefer the host-locked HTTPS cookie so a subdomain-tossed legacy cookie cannot shadow it.
  const cookie =
    parts.find((value) => value.startsWith("__Host-csrf_token=")) ??
    parts.find((value) => value.startsWith("csrf_token="));
  if (!cookie) return null;
  return decodeURIComponent(cookie.split("=").slice(1).join("="));
}
