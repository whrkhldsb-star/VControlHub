/**
 * Shared types for the health dashboard. Extracted from
 * `system-health-client.tsx` / `vps-status-client.tsx` so the split clients and `useHealthData`
 * hook can share them without circular imports.
 */

export type SystemHealthStatus = "healthy" | "warning" | "critical";

export type SystemHealthSummary = {
	total: number;
	healthy: number;
	warning: number;
	critical: number;
	overall: SystemHealthStatus;
};

export type ServerHealth = {
	serverId: string;
	serverName: string;
	host: string;
	enabled: boolean;
	status: "healthy" | "warning" | "critical" | "offline" | "unknown";
	cpu?: number;
	mem?: number;
	memUsedMb?: number;
	memTotalMb?: number;
	diskMax?: number;
	diskUsedLabel?: string;
	diskTotalLabel?: string;
	loadAvg1m?: number;
	networkInKbps?: number;
	networkOutKbps?: number;
	networkRxBytes?: number;
	networkTxBytes?: number;
	monthlyRxBytes?: number;
	monthlyTxBytes?: number;
	monthlyTrafficSince?: string;
	swapUsagePercent?: number;
	uptime?: string;
	uptimeSeconds?: number;
	lastCheck: string;
	lastSampleAt?: string | null;
	failedSince?: string;
	samplingIntervalSeconds?: number | null;
	metricsUnavailable?: boolean;
	/** RTT of the probe that ran before the metrics pull, when it succeeded. */
	latencyMs?: number;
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

export type MetricPoint = {
	cpu: number | null;
	mem: number | null;
	disk: number | null;
	online: boolean;
	t: string;
};

export type SystemHealthCheck = {
	id: string;
	label: string;
	status: SystemHealthStatus;
	message: string;
	detail?: string;
	params?: Record<string, string | number>;
	messageCode?: string;
};

export type SystemHealthReport = {
	generatedAt: string;
	summary: SystemHealthSummary;
	checks: SystemHealthCheck[];
};
