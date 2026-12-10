import { maskSecretsOnly } from "@/lib/command/output-masker";

/** Longest provider reason shown to a person. */
export const PROVIDER_ERROR_DETAIL_MAX_CHARS = 300;

/**
 * The provider's own reason for refusing a request, fit to show: the message of its JSON error (`error.message`,
 * `error`, `message`, `detail`), or a short plain-text body. One line, secrets and long token-like runs masked,
 * bounded. An HTML page (a proxy's error page) or an empty body gives nothing.
 */
export function sanitizeProviderErrorDetail(body: string | null | undefined): string | null {
	const raw = (body ?? "").trim();
	if (!raw) return null;
	let text: string | null = null;
	try {
		const parsed: unknown = JSON.parse(raw);
		const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
		const nested = record?.error && typeof record.error === "object" && !Array.isArray(record.error)
			? record.error as Record<string, unknown>
			: null;
		for (const candidate of [nested?.message, record?.error, record?.message, record?.detail, nested?.type, nested?.code]) {
			if (typeof candidate === "string" && candidate.trim()) {
				text = candidate;
				break;
			}
		}
	} catch {
		// Not JSON: a short plain sentence is still a reason; a page of markup is not.
		if (!/^\s*</.test(raw) && !/<html|<!doctype|<body/i.test(raw) && raw.length <= 2_000) text = raw;
	}
	if (!text) return null;
	const oneLine = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
	if (!oneLine) return null;
	const masked = (maskSecretsOnly(oneLine) ?? "")
		// Anything that still looks like a credential (a long unbroken run) is not part of a reason.
		.replace(/[A-Za-z0-9_\-+/=]{32,}/g, "[REDACTED]");
	return masked.length > PROVIDER_ERROR_DETAIL_MAX_CHARS ? `${masked.slice(0, PROVIDER_ERROR_DETAIL_MAX_CHARS)}…` : masked;
}

/**
 * Typed metadata for retry decisions. The raw provider body is never kept: only the kind of failure and a
 * sanitized, bounded reason (`detail`) to show the person who made the request.
 */
export class AiProviderHttpError extends Error {
	readonly failureKind: "access" | "quota" | "rate_limit" | "upstream" | "request";
	readonly retryAfterMs: number | null;
	/** The provider's reason for refusing the request itself (4xx), sanitized; null when it gave none or the failure is of another kind. */
	readonly detail: string | null;
	constructor(message: string, readonly status: number, body: string, retryAfter: string | null) {
		super(message);
		this.name = "AiProviderHttpError";
		this.failureKind = /insufficient[_\s-]*(quota|balance)|billing|payment.required|credit.*exhaust/i.test(body)
			? "quota" : status === 401 || status === 403 ? "access" : status === 429 ? "rate_limit" : status >= 500 ? "upstream" : "request";
		// Only a request the provider refused as such (400, 404, 413, 422: an unknown model, an oversized context, a
		// bad parameter) carries its reason on: the person can act on it. An access, quota, rate-limit or upstream
		// failure is described by its kind alone, and whatever diagnostics came with it stay out of the response.
		this.detail = this.failureKind === "request" ? sanitizeProviderErrorDetail(body) : null;
		const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
		const duration = Number.isFinite(seconds) ? seconds * 1000 : retryAfter ? Date.parse(retryAfter) - Date.now() : NaN;
		this.retryAfterMs = Number.isFinite(duration) && duration > 0 ? Math.min(duration, 24 * 60 * 60 * 1000) : null;
	}
}
