import Link from "next/link";
import type { BackupDrill } from "@/lib/backup/service";
import { drillOutcome } from "@/lib/backup/drill-report";
import { formatDateTime } from "@/lib/datetime/format";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { operationTaskHref } from "@/lib/ui/deep-links";
import type { Locale, TFn } from "@/lib/i18n/core";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { DrillChecks, readDrillChecks } from "@/components/backup/drill-checks";

/** A rehearsal passed when it finished and every check it reports passed. */
export function drillPassed(drill: Pick<BackupDrill, "status" | "result">) {
  const outcome = drillOutcome(drill);
  return outcome === "checked" || outcome === "isolated";
}

export function LatestDrill({ drill, locale, t }: { drill?: BackupDrill; locale: Locale; t: TFn }) {
  if (!drill) return null;
  const checks = readDrillChecks(drill.result);
  const passed = drillPassed(drill);
  const status = passed ? t("backupsPage.drill.passed") : getDomainStatusLabel(t, drill.status);
  return (
    <div data-inset className="mt-3 space-y-2 p-3 text-xs text-[var(--text-secondary)]">
      <div className="flex flex-wrap items-center gap-2">
        <strong>{t("backupsPage.drill.latest", { status })}</strong>
        <span>{formatDateTime(drill.time, locale)}</span>
        <Link href={operationTaskHref(`job:${drill.id}`)} className="underline">{t("backupsPage.drill.openTasks")}</Link>
      </div>
      {checks && <DrillChecks checks={checks} t={t} />}
      {drill.errorMessage && <p className="break-words text-[var(--danger)]">{localizeStoredSentence(drill.errorMessage, locale)}</p>}
    </div>
  );
}
