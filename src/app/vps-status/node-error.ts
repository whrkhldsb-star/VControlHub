import type { ServerHealth } from "@/app/health/health-types";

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

/**
 * Why a node could not be sampled, in the page's language. The collector's `error` is English ("Network
 * unreachable: ECONNREFUSED"); a reason it does not know (`errorDetail`) is the system's own text and stays as it is.
 */
export function nodeErrorText(server: Pick<ServerHealth, "error" | "errorKind" | "errorDetail" | "latencyMs">, t: Translate): string | null {
	if (!server.error) return null;
	if (!server.errorKind) return server.error;
	const detail = server.errorDetail ?? "";
	const known = REASONS.find(([pattern]) => pattern.test(detail))?.[1];
	return t(`vpsStatusPage.error.${server.errorKind}`, {
		detail: known ? t(`vpsStatusPage.error.reason.${known}`) : detail || t("vpsStatusPage.error.unknownReason"),
		rtt: server.latencyMs ?? "?",
	});
}
