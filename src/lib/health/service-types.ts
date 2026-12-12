/** Health classifications and the sample data used by collectors and alert evaluators. */
import type { sampledEndpoint, HealthEndpoint } from "./sample-binding";
import type { CounterDto } from "@/lib/monitoring/counters";
import type { ServerMetrics } from "@/lib/server/monitor";

export { isNowInAlertSilenceWindow } from "@/lib/alert/silence-window";
export { HEALTH_SAMPLE_INTERVAL_MINUTES } from "@/lib/uptime/sample-interval";

export type HealthStatus =
	| "healthy"
	| "warning"
	| "critical"
	| "offline"
	| "unknown";

export type ServerHealth = {
	[sampledEndpoint]?: HealthEndpoint;
	/** Ownership when a background or rule-directed sample was selected. */
	sampledTeamId?: string | null;
	serverId: string;
	serverName: string;
	host: string;
	enabled: boolean;
	status: HealthStatus;
	cpu?: number;
	mem?: number;
	/** Absolute memory usage from /proc/meminfo (MiB). */
	memUsedMb?: number;
	memTotalMb?: number;
	diskMax?: number;
	/** Human labels from `df` for primary/root mount (e.g. "12G", "50G"). */
	diskUsedLabel?: string;
	diskTotalLabel?: string;
	loadAvg1m?: number;
	networkInKbps?: number;
	networkOutKbps?: number;
	/** Cumulative interface counters (sum of non-lo ifaces) since boot. */
	networkRxBytes?: CounterDto;
	networkTxBytes?: CounterDto;
	monthlyRxBytes?: CounterDto;
	monthlyTxBytes?: CounterDto;
	/** ISO time of the first sample counted when that is well after the month started. */
	monthlyTrafficSince?: string;
	swapUsagePercent?: number;
	uptime?: string;
	/** RTT of the lightweight TCP probe that ran before the SSH pull.
	 *  Present whenever the probe succeeded (status !== "offline" due to
	 *  network error). Absent for disabled servers and for the "host up
	 *  but never reached by probe" historical records. */
	latencyMs?: number;
	/** Outcome of the TCP probe when one ran for this check; absent when the
	 *  check relied on a fresh Agent report instead. */
	probeStatus?: "ok" | "failed";
	lastCheck: string;
	metrics?: ServerMetrics;
	/** Reachable, with nothing to measure: a Windows server without the agent
	 *  has no metrics channel (collection is SSH-only, Linux-only), so the TCP
	 *  probe is its whole check. */
	metricsUnavailable?: boolean;
	error?: string;
	/** What failed, for the page to say in its language; `errorDetail` is the reason as the system gave it. */
	errorKind?: "network" | "ssh" | "collection";
	errorDetail?: string;
};

export type HealthOverview = {
	total: number;
	online: number;
	warning: number;
	critical: number;
	offline: number;
	servers: ServerHealth[];
};

/* ── Thresholds ───────────────────────────────────────────── */

export const WARN_CPU = 80;
export const CRIT_CPU = 95;
export const WARN_MEM = 85;
export const CRIT_MEM = 95;
export const WARN_DISK = 85;
export const CRIT_DISK = 95;

export function evaluateHealth(metrics: ServerMetrics): HealthStatus {
	const cpu = metrics.cpu.usagePercent;
	const mem = metrics.memory.usagePercent;
	const diskMax = Math.max(...metrics.disk.map((d) => d.usagePercent), 0);

	if ((cpu !== null && cpu >= CRIT_CPU) || mem >= CRIT_MEM || diskMax >= CRIT_DISK)
		return "critical";
	if ((cpu !== null && cpu >= WARN_CPU) || mem >= WARN_MEM || diskMax >= WARN_DISK)
		return "warning";
	return cpu === null ? "unknown" : "healthy";
}
