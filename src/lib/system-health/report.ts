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
