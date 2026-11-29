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

export function prefixedCookieCandidate(baseName: string): string {
	return baseName.startsWith(HOST_COOKIE_PREFIX) ? baseName : `${HOST_COOKIE_PREFIX}${baseName}`;
}

/**
 * Read a cookie from Next.js `cookies()` / `NextRequest.cookies`, always
 * preferring `__Host-<baseName>` over `<baseName>` so a subdomain-tossed legacy
 * cookie cannot shadow a host-locked HTTPS cookie.
 */
export function readPrefixedCookieFromStore(
	store: { get(name: string): { value: string } | undefined },
	baseName: string,
): string | undefined {
	const hostName = prefixedCookieCandidate(baseName);
	if (hostName !== baseName) {
		const hostVal = store.get(hostName)?.value;
		if (hostVal) return hostVal;
	}
	return store.get(baseName)?.value;
}

function parseSingleCookie(cookieHeader: string | null | undefined, name: string): string | null {
	if (!cookieHeader) return null;
	const prefix = `${name}=`;
	for (const part of cookieHeader.split(";")) {
		const trimmed = part.trim();
		if (!trimmed.startsWith(prefix)) continue;
		const raw = trimmed.slice(prefix.length);
		try {
			return decodeURIComponent(raw);
		} catch {
			return raw;
		}
	}
	return null;
}

/** Read a cookie from a raw HTTP `Cookie` header, preferring `__Host-<baseName>`. */
export function readPrefixedCookieFromHeader(
	cookieHeader: string | null | undefined,
	baseName: string,
): string | null {
	const hostName = prefixedCookieCandidate(baseName);
	if (hostName !== baseName) {
		const hostVal = parseSingleCookie(cookieHeader, hostName);
		if (hostVal) return hostVal;
	}
	return parseSingleCookie(cookieHeader, baseName);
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
