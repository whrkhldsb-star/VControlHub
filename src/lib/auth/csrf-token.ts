/** Reads the JS-visible token used by the double-submit CSRF flow. */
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
