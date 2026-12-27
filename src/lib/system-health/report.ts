import { isRecord } from "@/lib/type-guards";

export type SystemHealthStatus = "healthy" | "warning" | "critical";

export type SystemHealthCheck = {
  id: string;
  label: string;
  status: SystemHealthStatus;
  message: string;
  detail?: string;
  params?: Record<string, string | number>;
  messageCode?: string;
};

export type SystemHealthSummary = {
  total: number;
  healthy: number;
  warning: number;
  critical: number;
  overall: SystemHealthStatus;
};

export type SystemHealthReport = {
  generatedAt: string;
  summary: SystemHealthSummary;
  checks: SystemHealthCheck[];
};

export function summarizeSystemHealth(checks: SystemHealthCheck[]): SystemHealthSummary {
  const summary = checks.reduce(
    (acc, check) => {
      acc[check.status] += 1;
      return acc;
    },
    { total: checks.length, healthy: 0, warning: 0, critical: 0, overall: "healthy" as SystemHealthStatus },
  );
  summary.overall = summary.critical > 0 ? "critical" : summary.warning > 0 ? "warning" : "healthy";
  return summary;
}

function isCheck(value: unknown): value is SystemHealthCheck {
  return isRecord(value)
    && typeof value.id === "string" && value.id.length > 0
    && typeof value.label === "string" && typeof value.message === "string"
    && (value.status === "healthy" || value.status === "warning" || value.status === "critical")
    && (value.detail === undefined || typeof value.detail === "string")
    && (value.messageCode === undefined || typeof value.messageCode === "string")
    && (value.params === undefined || (isRecord(value.params)
      && Object.values(value.params).every(param => typeof param === "string" || Number.isFinite(param))));
}

/** Reject truncated or inconsistent snapshots before rendering the all-clear message. */
export function isSystemHealthReport(value: unknown): value is SystemHealthReport {
  if (!isRecord(value) || typeof value.generatedAt !== "string" || !Number.isFinite(Date.parse(value.generatedAt))) return false;
  const { summary, checks } = value;
  if (!isRecord(summary) || !Array.isArray(checks) || !checks.length || !checks.every(isCheck)) return false;
  if (new Set(checks.map(check => check.id)).size !== checks.length) return false;
  return Object.entries(summarizeSystemHealth(checks)).every(([key, count]) => summary[key] === count);
}
