/** The repair advice of the platform self-check. */

import type { TFn } from "@/lib/i18n/core";
import type { SystemHealthCheck, SystemHealthReport, SystemHealthStatus } from "@/lib/system-health/service";

export type RepairSuggestion = {
  id: string;
  label: string;
  description: string;
  action: string;
  status: SystemHealthStatus;
  href?: string;
};

type AdviceDefinition = {
  id: string;
  /** Translation key of the problem description shown when the advice applies. */
  issueKey: string;
  href?: string;
  covers: (check: SystemHealthCheck) => boolean;
};

/** Each piece of advice answers specific self-checks, never the global totals. */
const ADVICE: AdviceDefinition[] = [
  { id: "db", issueKey: "descriptionCritical", covers: ({ id }) => id === "database" || id === "env-database-url" },
  { id: "connections", issueKey: "description", covers: ({ id }) => id === "database-connections" },
  { id: "audit", issueKey: "description", href: "/audit?action=audit.records_lost", covers: ({ id }) => id === "audit-records" },
  { id: "workers", issueKey: "description", href: "/operation-tasks", covers: ({ id }) => id === "worker-heartbeats" },
  { id: "services", issueKey: "descriptionCritical", covers: ({ id }) => id.endsWith("-service") },
  { id: "directories", issueKey: "description", covers: ({ id }) => id === "data-directories" },
  {
    id: "inventory", issueKey: "description",
    covers: ({ id, messageCode }) => id === "server-inventory"
      || (messageCode === "unavailable" && (id === "storage-inventory" || id === "notification-settings")),
  },
  { id: "storage", issueKey: "description", href: "/files", covers: (check) => check.id === "storage-inventory" && check.messageCode !== "unavailable" },
  { id: "notifications", issueKey: "description", href: "/settings#notifications", covers: (check) => check.id === "notification-settings" && check.messageCode !== "unavailable" },
];

function actionKey(id: string, params: SystemHealthCheck["params"]) {
  if (id === "connections" && (params?.limiting === "role" || params?.limiting === "database")) return params.limiting;
  if (id === "directories" && (params?.platform === "win32" || params?.platform === "compose")) return params.platform;
  return "action";
}

/** Advice for the checks that are not healthy, worst first; empty when all pass. */
export const repairSuggestions = (
  report: SystemHealthReport | null | undefined,
  t: TFn,
): RepairSuggestion[] => {
  if (!report) return [];
  const suggestions = ADVICE.flatMap((advice): RepairSuggestion[] => {
    const failing = report.checks.filter((check) => check.status !== "healthy" && advice.covers(check));
    if (failing.length === 0) return [];
    const params = failing[0]!.params;
    const action = actionKey(advice.id, params);
    return [{
      id: advice.id,
      label: t(`healthPage.repair.${advice.id}.label`),
      description: t(`healthPage.repair.${advice.id}.${advice.issueKey}`),
      // The units as this install names them (they follow APP_SLUG), the directories and the service's account.
      action: t(`healthPage.repair.${advice.id}.${action}`, { ...params, units: failing.map((check) => check.params?.unit).filter(Boolean).join(" / ") }),
      status: failing.some((check) => check.status === "critical") ? "critical" : "warning",
      href: advice.href,
    }];
  });
  return suggestions.sort((a, b) => Number(b.status === "critical") - Number(a.status === "critical"));
};
