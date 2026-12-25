/**
 * Why a server could not be sampled, in words. The collector keeps the system's own text (`errorDetail`:
 * "Connection timeout (2000ms)", "ECONNREFUSED"); the node status page and the alert messages name the reasons it
 * gives most often from this one list, and keep a reason it does not know as the system gave it. Client-safe.
 */
type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** What the system reports most often, by the words it uses. */
const REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Connection timeout\b|\bETIMEDOUT\b/i, "timeout"],
  [/\bECONNREFUSED\b/i, "refused"],
  [/\b(?:EHOSTUNREACH|ENETUNREACH)\b/i, "unreachable"],
  [/\b(?:ENOTFOUND|EAI_AGAIN)\b/i, "unresolved"],
  [/\bECONNRESET\b/i, "reset"],
  [/handshake timed out|timed out while waiting for handshake/i, "handshake"],
  [/all configured authentication methods failed/i, "auth"],
];

/** The reason in the reader's language: a known one in words, an unknown one as it is, none as "unknown reason". */
export function sampleErrorReason(detail: string | null | undefined, t: Translate): string {
  const known = detail ? REASONS.find(([pattern]) => pattern.test(detail))?.[1] : undefined;
  return known ? t(`vpsStatusPage.error.reason.${known}`) : detail || t("vpsStatusPage.error.unknownReason");
}
