import Link from "next/link";
import { formatBackupSize, type BackupHeadline } from "@/lib/backup/service";
import { formatDateTime } from "@/lib/datetime/format";
import type { Locale, TFn } from "@/lib/i18n/core";
import { getBackupTypeLabel } from "@/lib/i18n/domain-labels";
import { backupRecordHref, operationTaskHref } from "@/lib/ui/deep-links";
import { Notice } from "@/components/ui-primitives";
import { isActiveBackupStatus } from "./backup-status";
import { BackupDrillButton } from "./backup-drill-button";
import { drillPassed } from "./drill-report";

/**
 * The answer at the top of the page to "is my backup all right, and could I restore it?": the newest successful
 * backup, whether its copy outside arrived, what went wrong since, and the last restore rehearsal with a button to
 * rehearse again. Said in the warning colour when something needs doing.
 */
export function BackupHeadlineNotice({ headline, t, locale, canCreate, canRestore }: {
  headline: BackupHeadline;
  t: TFn;
  locale: Locale;
  canCreate: boolean;
  canRestore: boolean;
}) {
  const { latest, failedSince, late, hostOverdue, drill } = headline;
  const time = (value: Date) => formatDateTime(value, locale);
  const drilling = drill ? isActiveBackupStatus(drill.status) : false;
  const drillOutcome = !drill ? null : drilling ? "running" : drillPassed(drill) ? "passed" : "failed";
  // A failure already said explains a late schedule whose occurrence came before it.
  const lateShown = late && !(failedSince && failedSince.at >= late.dueAt) ? late : null;
  const warnings = [
    failedSince ? <>{t(latest ? "backupsPage.headline.failedSince" : "backupsPage.headline.failedOnly", { time: time(failedSince.at) })} <Link href={backupRecordHref(failedSince.id)} className="underline">{t("backupsPage.headline.seeRecord")}</Link></> : null,
    lateShown ? t("backupsPage.headline.late", { name: lateShown.schedule, time: time(lateShown.dueAt) }) : null,
    hostOverdue ? t("backupsPage.headline.hostOverdue", { time: time(hostOverdue) }) : null,
    latest?.offsite === "failed" ? t("backupsPage.headline.offsite.failed") : null,
  ].filter(Boolean);
  const tone = !latest || warnings.length || drillOutcome === "failed" ? "warning" : drillOutcome === "passed" && latest.offsite !== "pending" ? "success" : "info";
  const title = latest
    ? [
      t("backupsPage.headline.latest", { type: getBackupTypeLabel(t, latest.type), time: time(latest.completedAt), size: formatBackupSize(latest.fileSize) }),
      latest.id === null ? t("backupsPage.headline.byHost") : null,
      latest.offsite === "uploaded" ? t("backupsPage.headline.offsite.uploaded") : latest.offsite === "pending" ? t("backupsPage.headline.offsite.pending") : null,
    ].filter(Boolean).join(" · ")
    : t("backupsPage.headline.none");
  return (
    <Notice tone={tone} className="mb-5" title={title} data-backup-headline={tone}>
      {!latest && <p>{canCreate ? t("backupsPage.headline.noneHint", { create: t("backupsPage.create.title"), schedule: t("backupsPage.section.schedule") }) : t("backupsPage.headline.noneAsk")}</p>}
      {warnings.map((warning, index) => <p key={index} className="font-medium text-[var(--warning)]">{warning}</p>)}
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className={drillOutcome === "failed" ? "font-medium text-[var(--warning)]" : undefined}>
          {drill ? t(`backupsPage.headline.drill.${drillOutcome}`, { time: time(drill.time) }) : t("backupsPage.headline.drill.never")}
          {drill ? <> <Link href={operationTaskHref(`job:${drill.id}`)} className="underline">{t("backupsPage.drill.openTasks")}</Link></> : null}
        </span>
        {canRestore && latest?.id && !drilling ? (
          <BackupDrillButton backupId={latest.id} disabled={false} label={t(drill ? "backupsPage.headline.drill.again" : "backupsPage.headline.drill.first")} />
        ) : null}
      </div>
      {canCreate && latest?.id === null ? <p className="mt-1">{t("backupsPage.headline.hostDrillHint", { create: t("backupsPage.create.title") })}</p> : null}
    </Notice>
  );
}
