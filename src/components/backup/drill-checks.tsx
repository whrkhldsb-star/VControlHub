import { isRecord } from "@/lib/type-guards";
import type { TFn } from "@/lib/i18n/core";
import { StatusBadge } from "@/components/status-badge";

const checkLabels = new Map([
  ["artifact", "backupsPage.drill.artifact"],
  ["sha256", "backupsPage.drill.digest"],
  ["gzip", "backupsPage.drill.compression"],
  ["database-format", "backupsPage.drill.dump"],
  ["full-database", "backupsPage.drill.dump"],
  ["archive-index", "backupsPage.drill.archive"],
  ["isolated-import", "backupsPage.drill.import"],
  ["release-migration", "backupsPage.drill.migrate"],
  ["business-data", "backupsPage.drill.business"],
  ["file-history", "backupsPage.drill.history"],
]);

export function readDrillChecks(payload: unknown) {
  if (!isRecord(payload) || !isRecord(payload.drillReport)) return null;
  const { checks } = payload.drillReport;
  if (!Array.isArray(checks)) return null;
  return checks.flatMap(check => {
    if (!isRecord(check) || typeof check.name !== "string") return [];
    const label = checkLabels.get(check.name);
    if (!label || (check.status !== "passed" && check.status !== "failed")) return [];
    return [{ label, passed: check.status === "passed" }];
  });
}

export function DrillChecks({ checks, t }: { checks: NonNullable<ReturnType<typeof readDrillChecks>>; t: TFn }) {
  return (
    <>
      <ul className="flex flex-wrap gap-2">
        {checks.map(({ label, passed }) => (
          <li key={label}>
            <StatusBadge tone={passed ? "success" : "danger"}>
              {t(label)} · {t(passed ? "backupsPage.drill.passed" : "common.status.failed")}
            </StatusBadge>
          </li>
        ))}
      </ul>
      <p>{t(checks.some(check => check.label === "backupsPage.drill.import" && check.passed)
        ? "backupsPage.drill.isolated" : "backupsPage.drill.limit")}</p>
    </>
  );
}
