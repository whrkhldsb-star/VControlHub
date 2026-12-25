import { maskSecretsOnly } from "@/lib/command/output-masker";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { isRecord } from "@/lib/type-guards";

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
 * The common refusals a person can fix themselves, told apart so the page can say what to do: a model id the
 * provider does not know (or the key may not use), a conversation longer than the model's context window, a key
 * the provider rejects. They used to read alike ("request rejected (400)").
 */
export type ProviderRequestReason = "model_not_found" | "context_length" | "invalid_key" | "endpoint_not_found";
const failureKinds = ["access", "quota", "rate_limit", "upstream", "request"] as const;
type ProviderFailureKind = typeof failureKinds[number];

/** Only the start of a body is looked at: error documents put their reason first. */
const REASON_SCAN_CHARS = 4_000;
const CONTEXT_LENGTH = /context[_\s-]?length|context[_\s-]?window|maximum context|too many tokens|prompt is too long|input is too long|reduce the length of the messages|exceeds? the (?:model'?s? )?(?:context|maximum (?:context|input))|token limit/i;
const MODEL_NOT_FOUND = /model[_\s-]?not[_\s-]?found|no such model|unknown model|invalid model|does not exist or you do not have access|model\b[^.\n]{0,80}\b(?:does not exist|not found|is not supported|not supported|is unavailable)/i;
const INVALID_KEY = /invalid[_\s-]?api[_\s-]?key|incorrect api key|invalid x-api-key|api[_\s-]?key[^.\n]{0,40}\b(?:invalid|not valid|expired|revoked)/i;

/**
 * Which fixable refusal a provider's 4xx is, read from its status and body (the body is matched, never kept).
 * Null when it is none of them, or the failure is of another kind.
 */
export function providerRequestReason(
  failureKind: ProviderFailureKind,
  status: number,
  body: string,
): ProviderRequestReason | null {
  const text = (body ?? "").slice(0, REASON_SCAN_CHARS);
  if (failureKind === "access") return INVALID_KEY.test(text) ? "invalid_key" : null;
  if (failureKind !== "request") return null;
  if (status === 413 || CONTEXT_LENGTH.test(text)) return "context_length";
  if (MODEL_NOT_FOUND.test(text) || (status === 404 && /\bmodel\b/i.test(text))) return "model_not_found";
  if (status === 404 || status === 405) return "endpoint_not_found";
  return null;
}

/**
 * Typed metadata for retry decisions. The raw provider body is never kept: only the kind of failure, which fixable
 * refusal it is (`requestReason`), and a sanitized, bounded reason (`detail`) to show the person who made the request.
 */
export class AiProviderHttpError extends Error {
  /** The route and HTTP adapter can be loaded in different server bundles. */
  static isFailure(error: unknown): error is Pick<AiProviderHttpError, "status" | "failureKind"> {
    return isRecord(error) && typeof error.status === "number" && failureKinds.some(kind => kind === error.failureKind);
  }

  readonly failureKind: ProviderFailureKind;
  /** A model the provider does not know, an oversized conversation or a rejected key; null otherwise. */
  readonly requestReason: ProviderRequestReason | null;
  readonly retryAfterMs: number | null;
  /** The provider's reason for refusing the request itself (4xx), sanitized; null when it gave none or the failure is of another kind. */
  readonly detail: string | null;
  constructor(message: string, readonly status: number, body: string, retryAfter: string | null) {
    super(message);
    this.name = "AiProviderHttpError";
    this.failureKind = /insufficient[_\s-]*(quota|balance)|billing|payment.required|credit.*exhaust/i.test(body)
      ? "quota" : status === 401 || status === 403 ? "access" : status === 429 ? "rate_limit" : status >= 500 ? "upstream" : "request";
    this.requestReason = providerRequestReason(this.failureKind, status, body);
    // Only a request the provider refused as such (400, 404, 413, 422: an unknown model, an oversized context, a
    // bad parameter) carries its reason on: the person can act on it. An access, quota, rate-limit or upstream
    // failure is described by its kind alone, and whatever diagnostics came with it stay out of the response.
    this.detail = this.failureKind === "request" ? sanitizeProviderErrorDetail(body) : null;
    const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
    const duration = Number.isFinite(seconds) ? seconds * 1000 : retryAfter ? Date.parse(retryAfter) - Date.now() : NaN;
    this.retryAfterMs = Number.isFinite(duration) && duration > 0 ? Math.min(duration, 24 * 60 * 60 * 1000) : null;
  }
}

/**
 * What a person reads when a provider refused to list its models: a key it rejects, an endpoint it does not have,
 * or the kind of failure it reported. Null for a failure that is not the provider's answer.
 */
export function modelListRefusalMessage(error: unknown): string | null {
  if (!AiProviderHttpError.isFailure(error)) return null;
  const { failureKind, status } = error;
  if (failureKind === "access") return apiCopy("apiCopy.ai.models.access", { status });
  if (failureKind === "request") return apiCopy("apiCopy.ai.models.endpoint", { status });
  return t(`apiAiChat.providerError.${failureKind}`, { status });
}
