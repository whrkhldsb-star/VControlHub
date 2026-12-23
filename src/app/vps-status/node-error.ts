import type { ServerHealth } from "@/app/health/health-types";
import { sampleErrorReason } from "@/lib/monitoring/sample-error-reason";

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * Why a node could not be sampled, in the page's language. The collector's `error` is English ("Network
 * unreachable: ECONNREFUSED"); a reason it does not know (`errorDetail`) is the system's own text and stays as it is.
 */
export function nodeErrorText(server: Pick<ServerHealth, "error" | "errorKind" | "errorDetail" | "latencyMs">, t: Translate): string | null {
	if (!server.error) return null;
	if (!server.errorKind) return server.error;
	return t(`vpsStatusPage.error.${server.errorKind}`, { detail: sampleErrorReason(server.errorDetail, t), rtt: server.latencyMs ?? "?" });
}
