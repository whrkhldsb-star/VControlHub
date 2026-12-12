/** Health classifications and the sample data used by collectors and alert evaluators. */
import type { HealthStatus, ServerHealth, ServerMetrics } from "@/lib/monitoring";

export { isNowInAlertSilenceWindow } from "@/lib/alert/silence-window";
export { HEALTH_SAMPLE_INTERVAL_MINUTES } from "@/lib/uptime/sample-interval";

export type { HealthStatus, ServerHealth };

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
