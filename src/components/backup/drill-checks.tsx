import { readDrillChecks } from "@/lib/backup/drill-report";
import type { TFn } from "@/lib/i18n/core";
import { StatusBadge } from "@/components/status-badge";

export { readDrillChecks };

export function DrillChecks({ checks, t }: { checks: NonNullable<ReturnType<typeof readDrillChecks>>; t: TFn }) {
  return (
    <>
      <ul className="flex flex-wrap gap-2">
        {checks.map(({ name, label, passed }) => (
          <li key={name}>
            <StatusBadge tone={passed ? "success" : "danger"}>
              {t(label)} · {t(passed ? "backupsPage.drill.passed" : "common.status.failed")}
            </StatusBadge>
          </li>
        ))}
      </ul>
      <p>{t(checks.some(check => check.name === "isolated-import" && check.passed)
        ? "backupsPage.drill.isolated" : "backupsPage.drill.limit")}</p>
    </>
  );
}
