/**
 * `__Host-` cookie prefix helper (RFC 6265bis).
 *
 * Kept in its own leaf module so route handlers can compute host-locked HTTPS
 * cookie names without introducing new exports on `@/lib/auth/session` or
 * `@/lib/auth/csrf` (which many route unit tests partially mock).
 *
 * Enabled automatically in production HTTPS requests (`NODE_ENV === "production"`
 * and `isHttps === true`, overridable via `AUTH_COOKIE_HOST_PREFIX=true|false`).
 */
export const HOST_COOKIE_PREFIX = "__Host-";

export function shouldUseHostCookiePrefix(isHttps: boolean): boolean {
  if (!isHttps) return false;
  const override = process.env.AUTH_COOKIE_HOST_PREFIX?.trim().toLowerCase();
  if (override === "false" || override === "0") return false;
  if (override === "true" || override === "1") return true;
  return process.env.NODE_ENV === "production";
}

export function hostPrefixedCookieName(baseName: string, isHttps: boolean): string {
  if (!shouldUseHostCookiePrefix(isHttps) || baseName.startsWith(HOST_COOKIE_PREFIX)) {
    return baseName;
  }
  return `${HOST_COOKIE_PREFIX}${baseName}`;
}

export function prefixedCookieCandidate(baseName: string): string {
  return baseName.startsWith(HOST_COOKIE_PREFIX) ? baseName : `${HOST_COOKIE_PREFIX}${baseName}`;
}

/**
 * The value of a sign-in cookie: `__Host-<baseName>` before `<baseName>`, because a page on a sub-domain can write the
 * second but not the first. `read` gets one cookie by its name; this is the only place that knows both.
 */
export function readPrefixedCookie(read: (name: string) => string | null | undefined, baseName: string): string | undefined {
  const hostName = prefixedCookieCandidate(baseName);
  return (hostName !== baseName ? read(hostName) : undefined) || read(baseName) || undefined;
}

/** From Next.js `cookies()` or `NextRequest.cookies`. */
export function readPrefixedCookieFromStore(store: { get(name: string): { value: string } | undefined }, baseName: string): string | undefined {
  return readPrefixedCookie((name) => store.get(name)?.value, baseName);
}

/**
 * Expire both `__Host-<baseName>` and `<baseName>` in a mutable cookie store.
 * `__Host-` cookies MUST carry `secure: true` and `path: "/"` or browsers reject
 * the Set-Cookie deletion header.
 */
export function expireCookieInStore(
  store: {
    set?: (name: string, value: string, options?: Record<string, unknown>) => unknown;
    delete?: (name: string) => unknown;
  },
  baseName: string,
  options: { httpOnly?: boolean } = {},
): void {
  const httpOnly = options.httpOnly ?? true;
  const hostName = prefixedCookieCandidate(baseName);
  if (typeof store.set === "function") {
    store.set(baseName, "", { httpOnly, sameSite: "lax", path: "/", maxAge: 0 });
    if (hostName !== baseName) {
      store.set(hostName, "", { httpOnly, sameSite: "lax", secure: true, path: "/", maxAge: 0 });
    }
    return;
  }
  store.delete?.(baseName);
  if (hostName !== baseName) store.delete?.(hostName);
}
