/**
 * `__Host-` cookie prefix helper (RFC 6265bis).
 *
 * Kept in its own leaf module so route handlers can compute host-locked HTTPS
 * cookie names without introducing new exports on `@/lib/auth/session` or
 * `@/lib/auth/csrf` (which many route unit tests partially mock).
 *
 * Enabled automatically in production HTTPS requests (`NODE_ENV === "production"`
 * and `isHttps === true`, overridable via `AUTH_COOKIE_HOST_PREFIX=true|false`).
 * All server/browser readers always prefer `__Host-<name>` over `<name>` so a
 * subdomain-tossed cookie cannot shadow a host-locked cookie.
 */
export const HOST_COOKIE_PREFIX = "__Host-";

export function shouldUseHostCookiePrefix(isHttps: boolean): boolean {
	if (!isHttps) return false;
	const override = process.env.AUTH_COOKIE_HOST_PREFIX?.trim().toLowerCase();
	if (override === "false" || override === "0") return false;
	if (override === "true" || override === "1") return true;
	return process.env.NODE_ENV === "production";
}

export function hostPrefixedCookieName(baseName: string, isHttps: boolean, allowPrefix = true): string {
	if (!allowPrefix || !shouldUseHostCookiePrefix(isHttps) || baseName.startsWith(HOST_COOKIE_PREFIX)) {
		return baseName;
	}
	return `${HOST_COOKIE_PREFIX}${baseName}`;
}
