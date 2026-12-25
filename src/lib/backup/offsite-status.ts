import { decodeStructuredMessage, encodeStructuredMessage, limitStoredMessage } from "@/lib/i18n/structured-message";

export const OFFSITE_FAILURE_CODE = "backend.stored.offsiteFailure";

export function offsiteFailure(detail: string, limit = 2000) {
  return limitStoredMessage(encodeStructuredMessage({ code: OFFSITE_FAILURE_CODE, params: { detail } }), limit);
}

// compat(remove by 2027-06-30): completed backups can still carry the old upload diagnostic until backfilled.
export const OFFSITE_FAILURE_PREFIX = "[offsite-upload]";

export function hasOffsiteFailure(record: { status: string; errorMessage?: string | null }) {
  if (record.status !== "COMPLETED" || !record.errorMessage) return false;
  return decodeStructuredMessage(record.errorMessage)?.code === OFFSITE_FAILURE_CODE || record.errorMessage.startsWith(OFFSITE_FAILURE_PREFIX);
}

export const offsiteProblems = ["dns", "refused", "timeout", "auth", "other"] as const;
export type OffsiteProblem = typeof offsiteProblems[number];

/** Older upload records keep the network or provider code inside a diagnostic string. */
export function offsiteProblem(diagnostic: string, status?: number): OffsiteProblem {
  if (/ENOTFOUND|EAI_AGAIN|name or service not known|could not resolve/i.test(diagnostic)) return "dns";
  if (/ECONNREFUSED|connection refused/i.test(diagnostic)) return "refused";
  if (status === 408 || status === 504 || /ETIMEDOUT|timeout|timed out|deadline exceeded/i.test(diagnostic)) return "timeout";
  if (status === 401 || status === 403 || /AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|InvalidToken|Forbidden|Unauthorized|\b40[13]\b/i.test(diagnostic)) return "auth";
  return "other";
}

export type OffsiteTest = { time: string } & (
  | { kind: "ok"; latencyMs: number }
  | { kind: "config_invalid" }
  | { kind: "s3_error"; problem: OffsiteProblem }
);
