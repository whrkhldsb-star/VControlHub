/**
 * Health service — types, constants, and pure helpers.
 *
 * No prisma, no I/O. Imports nothing but `ServerMetrics` (a server-side
 * type) so the classification thresholds can be re-evaluated by the
 * collectors / alert evaluators.
 */
import { sampledEndpoint, type HealthEndpoint } from "./sample-binding";
import type { CounterDto } from "@/lib/monitoring/counters";
import type { ServerMetrics } from "@/lib/server/monitor";
import { wallClockInAppTimeZone } from "@/lib/datetime/time-zone";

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

/**
 * Cadence of the background health sampler (`health.sample`). Single source of
 * truth: the sampling worker derives its timer interval from this, and the
 * uptime rollup treats each MetricSnapshot row as covering this many minutes.
 * Keeping both off one constant stops the two "5 minutes" from silently
 * drifting apart (which would skew ServerUptimeSnapshot online/offline minutes).
 */
export const HEALTH_SAMPLE_INTERVAL_MINUTES = 5;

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

/* ── Silence window helper ────────────────────────────────── */

const SILENCE_WINDOW_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * True when `now` falls inside any `HH:mm-HH:mm` silence window.
 *
 * Windows are wall-clock times in the application time zone (APP_TIME_ZONE,
 * as every schedule in the app), not the host's: on a UTC host "00:00-08:00"
 * used to silence 08:00-16:00 Beijing time. `start === end` means "all day".
 */
export function isNowInAlertSilenceWindow(windows: readonly string[], now: Date = new Date()): boolean {
	if (windows.length === 0) return false;
	const wall = wallClockInAppTimeZone(now);
	const currentMinutes = wall.hour * 60 + wall.minute;
	for (const window of windows) {
		const match = SILENCE_WINDOW_PATTERN.exec(window);
		if (!match) continue;
		const start = Number(match[1]) * 60 + Number(match[2]);
		const end = Number(match[3]) * 60 + Number(match[4]);
		if (start === end) return true;
		if (start < end) {
			if (currentMinutes >= start && currentMinutes < end) return true;
		} else if (currentMinutes >= start || currentMinutes < end) {
			return true;
		}
	}
	return false;
}
