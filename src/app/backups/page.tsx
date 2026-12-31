import { sessionHasPermission } from "@/lib/auth/authorization";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { backupRecordPage, buildBackupRestoreCommand, buildPortableBackupCommand, formatBackupSize, getBackupHeadline, isBackupType, latestBackupDrills, listBackupRecords, listCompletedBackupOptions, resolveBackupPath, summarizeBackupPolicy } from "@/lib/backup/service";
import { getLocalStorageBackupCoverage, type LocalStorageBackupCoverage } from "@/lib/backup/coverage";
import { DELETABLE_BACKUP_STATUSES } from "@/lib/backup/record-actions";
import { config } from "@/lib/config/env";
import { getServerLocale, t as translate, type TFn } from "@/lib/i18n/translations";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { PageShell, EmptyState, PageHeader, StatCard, StatGrid, SurfacePanel, ListPanel, ListRow } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { Badge, Notice } from "@/components/ui-primitives";
import { BackupsAutoRefresh } from "./backups-auto-refresh";
import { isActiveBackupStatus } from "./backup-status";
import { CreateBackupForm } from "./create-backup-form";
import { ScheduleBackupForm } from "./schedule-backup-form";
import { ServerRecoveryPoints } from "./server-recovery-points";
import { RestoreBackupButton } from "./restore-backup-button";
import { RetentionButton } from "./retention-button";
import { RetryBackupRecordButton } from "./retry-backup-record-button";
import { VoidBackupRecordButton } from "./void-backup-record-button";
import { DeleteBackupRecordButton } from "./delete-backup-record-button";
import { Download } from "@/components/icons";
import { loadOffsitePanel, OffsitePanel } from "./offsite-panel";
import { OffsiteIssue } from "./offsite-problem";
import { BackupFailure } from "./backup-failure";
import { LatestDrill } from "./drill-report";
import { BackupDrillButton } from "./backup-drill-button";
import { MigrationWizardPanel } from "./migration-wizard-panel";
import { BackupHeadlineNotice } from "./backup-headline";
import { loadOffsiteConfig } from "@/lib/settings/offsite";
import { hasOffsiteFailure } from "@/lib/backup/offsite-status";
import { formatDateTime } from "@/lib/datetime/format";
import { getBackupTypeLabel, getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { createLogger } from "@/lib/logging";
import { Disclosure } from "@/components/ui/disclosure";
import { PageGuide } from "@/components/page-guide";
import { ButtonLink } from "@/components/action-button";

export const dynamic = "force-dynamic";

const projectRoot = config.app.appDir || process.cwd();
const logger = createLogger("backups:page");

function BackupRecords({ backups, totalRecords, canCreate, canRestore, drills, t, locale }: {
  backups: Awaited<ReturnType<typeof listBackupRecords>>[number][];
  totalRecords: number;
  canCreate: boolean;
  canRestore: boolean;
  drills: Awaited<ReturnType<typeof latestBackupDrills>>;
  t: TFn;
  locale: Awaited<ReturnType<typeof getServerLocale>>;
}) {
  const unfinished = backups.some((b) => b.status !== "COMPLETED");
  return (
    <ListPanel
      title={t("backupsPage.records.title")}
      description={<>
        <p>{t("backupsPage.records.count", { count: backups.length })}</p>
        {/* Said once for the list, not under every record it concerns. */}
        {unfinished && canCreate ? <p>{t("backupsPage.records.voidHint")}</p> : null}
      </>}
      count={totalRecords}
      empty={backups.length === 0 ? <EmptyState title={t("backupsPage.records.empty")} text={t("backupsPage.records.emptyHint")} /> : undefined}
    >
        {backups.map((b) => (
          <ListRow key={b.id}>
            {/* A schedule's card leads here to the backup it queued. */}
            <span id={`backup-${b.id}`} className="block scroll-mt-24" aria-hidden />
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <h3 className="ui-title-group">{t("backupsPage.records.typeStatus", { type: getBackupTypeLabel(t, b.type), status: hasOffsiteFailure(b) ? t("backupsPage.failure.offsite.label") : getDomainStatusLabel(t, b.status) })}</h3>
                <p className="mt-1 text-xs text-[var(--text-muted)]">{t("backupsPage.records.pathTime", { path: b.filePath, time: formatDateTime(b.createdAt, locale) })}</p>
              </div>
              <Badge>{b.creator?.displayName || b.creator?.username || t("backupsPage.records.creatorSystem")}</Badge>
            </div>
            <div className="mt-2 flex flex-wrap gap-3 text-xs text-[var(--text-muted)]">
              <span>{t("backupsPage.records.size", { size: formatBackupSize(b.fileSize) })}</span>
              <span>{b.completedAt ? t("backupsPage.records.completedAt", { time: formatDateTime(b.completedAt, locale) }) : t("backupsPage.records.notCompleted")}</span>
            </div>
            {b.errorMessage && !hasOffsiteFailure(b) && <BackupFailure t={t} message={localizeStoredSentence(b.errorMessage, locale)} />}
            {hasOffsiteFailure(b) && <OffsiteIssue t={t} diagnostic={b.errorMessage && localizeStoredSentence(b.errorMessage, locale)} />}
            {b.note && <p className="mt-2 text-xs text-[var(--text-muted)]">{b.note}</p>}
            {canRestore && <LatestDrill drill={drills.get(b.id)} locale={locale} t={t} />}
            {canRestore || canCreate ? (
              <div className="mt-3 flex flex-wrap items-start gap-2">
                {canRestore && (
                  <RestoreBackupButton
                    backupId={b.id} backupType={b.type} createdAt={b.createdAt.toISOString()}
                    filePath={b.filePath} note={b.note} disabled={b.status !== "COMPLETED"}
                  />
                )}
                {canRestore ? <BackupDrillButton key={drills.get(b.id)?.id} backupId={b.id} disabled={b.status !== "COMPLETED" || isActiveBackupStatus(drills.get(b.id)?.status ?? "")} /> : null}
                {canCreate && b.status === "FAILED" ? <RetryBackupRecordButton backupId={b.id} status={b.status} /> : null}
                {canCreate && b.status !== "COMPLETED" ? <VoidBackupRecordButton backupId={b.id} status={b.status} /> : null}
                {/* One backup at a time: its file, or the record with its file. */}
                {canRestore && b.status === "COMPLETED" ? (
                  <a href={`/api/backups?download=${encodeURIComponent(b.id)}`} download data-action-button="" data-size="sm" data-variant="secondary" className="inline-flex w-fit items-center gap-1.5">
                    <Download aria-hidden />
                    <span>{t("backupsPage.records.download")}</span>
                  </a>
                ) : null}
                {canCreate && DELETABLE_BACKUP_STATUSES.some((status) => status === b.status) ? <DeleteBackupRecordButton backupId={b.id} filePath={b.filePath} /> : null}
              </div>
            ) : null}
            {/* Why the greyed restore and rehearsal buttons cannot be pressed, beside them. */}
            {canRestore && b.status !== "COMPLETED" ? (
              <p className="mt-2 text-xs text-[var(--text-muted)]" data-restore-blocked>{t("backupsPage.records.restoreBlocked", { status: getDomainStatusLabel(t, b.status) })}</p>
            ) : canRestore && isActiveBackupStatus(drills.get(b.id)?.status ?? "") ? (
              <p className="mt-2 text-xs text-[var(--text-muted)]" data-restore-blocked>{t("backupsPage.drill.busy")}</p>
            ) : null}
            {b.status === "VOIDED" && (canRestore || canCreate) ? (
              <p className="mt-2 text-xs text-[var(--text-muted)]">{t("backupsPage.records.voidedLabel")}</p>
            ) : null}
            {canRestore ? (() => {
              const resolvedBackupPath = (() => {
                try {
                  return resolveBackupPath(projectRoot, b.filePath);
                } catch {
                  return undefined;
                }
              })();
              return (
                <Disclosure variant="inset" className="mt-3" title={t("backupsPage.records.showCommands")}>
                  <div className="grid gap-2">
                    <code className="ui-mono block overflow-auto rounded-md bg-[var(--surface-elevated)] p-3 text-xs text-[var(--text-secondary)]">{buildPortableBackupCommand({ projectRoot, outputPath: b.filePath, type: isBackupType(b.type) ? b.type : undefined })}</code>
                    <code className="ui-mono block overflow-auto rounded-md bg-[var(--surface-elevated)] p-3 text-xs text-[var(--text-secondary)]">{buildBackupRestoreCommand({ projectRoot, backupPath: b.filePath, resolvedBackupPath, type: isBackupType(b.type) ? b.type : undefined })}</code>
                  </div>
                </Disclosure>
              );
            })() : null}
          </ListRow>
        ))}
    </ListPanel>
  );
}

export default async function BackupsPage({ searchParams }: { searchParams?: Promise<{ page?: string; record?: string }> }) {
  const locale = await getServerLocale();
  const t: TFn = (key, vars) => translate(key, locale, vars);
  const session = await requirePagePermission("backup:read", { redirectTo: "/backups" });
  const canCreate = sessionHasPermission(session, "backup:create");
  const canRestore = sessionHasPermission(session, "backup:restore");
  const canReadServers = sessionHasPermission(session, "server:read");
  const canReadTasks = sessionHasPermission(session, "task:read");
  const canManageSettings = sessionHasPermission(session, "user:manage");
  const params = await searchParams;
  const pageSize = 20;
  const page = typeof params?.record === "string" && params.record
    ? await backupRecordPage(session, params.record, pageSize)
    : Math.max(1, Math.min(1_000_000, Number.parseInt(params?.page ?? "", 10) || 1));
  const [records, completed, offsiteState, coverageState, headline] = await Promise.all([
    listBackupRecords(session, pageSize + 1, (page - 1) * pageSize),
    canCreate ? listCompletedBackupOptions(session) : null,
    canCreate ? loadOffsitePanel(session) : null,
    getLocalStorageBackupCoverage()
      .then((value) => ({ value, failed: false }))
      .catch((error): { value: LocalStorageBackupCoverage; failed: boolean } => {
        logger.warn("Failed to work out which storage directories backups hold", error);
        return { value: { uncovered: [], fullOnly: [] }, failed: true };
      }),
    // Whether a copy outside is set up: unreadable settings are the offsite panel's to explain.
    loadOffsiteConfig().catch(() => null).then((offsite) => getBackupHeadline(session, Boolean(offsite?.enabled))),
  ]);
  const coverage = coverageState.value;
  // At most three paths are spelled out; the count says how many there are.
  const listDirectories = (directories: string[]) =>
    directories.length > 3
      ? t("backupsPage.coverage.more", { paths: directories.slice(0, 3).join(t("common.listSeparator")), count: directories.length })
      : directories.join(t("common.listSeparator"));
  const summary = summarizeBackupPolicy(records);
  const offsiteFailures = summary.failureSummary.find(item => item.category === "offsite")?.count ?? 0;
  const running = t("backupsPage.summary.inProgress", { count: summary.runningRecords });
  const backups = records.slice(0, pageSize);
  const drills = await latestBackupDrills(canRestore ? backups.map(b => b.id) : []);
  const drilling = Array.from(drills.values()).some(drill => isActiveBackupStatus(drill.status));
  return (
    <PageShell>
      <PageHeader eyebrow={t("backupsPage.eyebrow")} title={t("backupsPage.title")} description={t("backupsPage.description")} />
      <BackupHeadlineNotice headline={headline} t={t} locale={locale} canCreate={canCreate} canRestore={canRestore} />
      {/* A queued or running backup finishes on its own: keep the list current until it has. */}
      <BackupsAutoRefresh active={drilling || summary.runningRecords > 0 || backups.some((backup) => isActiveBackupStatus(backup.status))} />
      <PageGuide
        className="mb-5"
        title={t("backupsPage.guide.title")}
        summary={t("backupsPage.guide.summary")}
        steps={canCreate ? [
          t("backupsPage.guide.step1"),
          t("backupsPage.guide.step2"),
          t("backupsPage.guide.step3"),
        ] : [
          t("backupsPage.guide.readonlyStep1"),
          t("backupsPage.guide.readonlyStep2"),
        ]}
        links={[
          ...(canReadServers ? [{ href: "/servers", label: t("backupsPage.guide.linkServers") }] : []),
          ...(canReadTasks ? [{ href: "/operation-tasks", label: t("backupsPage.guide.linkTasks") }] : []),
        ]}
      />

      <p className="mb-2 text-xs text-[var(--text-secondary)]">{t(session.currentTeamId ? "backupsPage.scope.current" : "backupsPage.scope.all")}</p>
      <StatGrid cols={4}>
        <StatCard label={t("backupsPage.summary.completed")} value={String(summary.completedRecords)} detail={t("backupsPage.summary.totalRecords", { count: summary.totalRecords })} accent={summary.completedRecords > 0} accentColor="success" />
        <StatCard label={t("backupsPage.summary.usedSpace")} value={formatBackupSize(summary.totalCompletedSizeBytes)} detail={summary.largestCompleted ? t("backupsPage.summary.largestRecord", { type: getBackupTypeLabel(t, summary.largestCompleted.type), size: formatBackupSize(summary.largestCompleted.sizeBytes) }) : t("backupsPage.summary.largestNone")} />
        <StatCard label={t("backupsPage.summary.retentionNote")} value={String(summary.recordsOlderThan30Days)} detail={t("backupsPage.summary.retentionHint")} accent={summary.recordsOlderThan30Days > 0} accentColor="warning" />
        {/* One number per card: "异常/执行中 0 / 0" made the reader work out which figure was which. */}
        <StatCard label={t("backupsPage.summary.failed")} value={String(summary.failedRecords)} detail={offsiteFailures ? `${t("backupsPage.failure.offsite.label")} · ${offsiteFailures} · ${running}` : running} accent={summary.failedRecords > 0} accentColor="danger" />
      </StatGrid>

      {coverageState.failed && (
        <Notice tone="warning" className="mb-5" data-backup-coverage-error="true">
          {t("backupsPage.coverage.loadFailed")}
        </Notice>
      )}
      {coverage.uncovered.length > 0 && (
        <Notice tone="warning" className="mb-5" title={t("backupsPage.coverage.uncoveredTitle")} data-backup-coverage="uncovered">
          {t("backupsPage.coverage.uncovered", { paths: listDirectories(coverage.uncovered) })}
        </Notice>
      )}
      {coverage.fullOnly.length > 0 && (
        <Notice tone="info" className="mb-5" title={t("backupsPage.coverage.fullOnlyTitle")} data-backup-coverage="full-only">
          {t("backupsPage.coverage.fullOnly", { paths: listDirectories(coverage.fullOnly) })}
        </Notice>
      )}

      {canCreate && (
        <div id="create" className="mb-5 scroll-mt-24">
          <SurfacePanel title={t("backupsPage.create.title")} description={t("backupsPage.create.description")}>
            <CreateBackupForm canReadTasks={canReadTasks} />
          </SurfacePanel>
        </div>
      )}

      <div className="mb-5">
        <SurfacePanel
          title={t("backupsPage.overview.title")}
          description={t("backupsPage.overview.description")}
          actions={<span className="text-xs text-[var(--text-muted)]">{t("backupsPage.overview.latestCompleted", { date: formatDateTime(summary.latestCompletedAt, locale, t("backupsPage.overview.latestNone")) })}</span>}
        >
          <div className="grid gap-3 md:grid-cols-3">
            {(["DATABASE", "FILES", "FULL"] as const).map((type) => (
              <div key={type} data-inset className="p-3">
                <p className="text-xs font-semibold text-[var(--text-secondary)]">{getBackupTypeLabel(t, type)}</p>
                <p className="mt-1 text-sm text-[var(--text-primary)]">{t("backupsPage.overview.typeSummary", { count: summary.byType[type].count, size: formatBackupSize(summary.byType[type].sizeBytes) })}</p>
              </div>
            ))}
          </div>
        </SurfacePanel>
      </div>

      {summary.failureSummary.length > 0 ? (
      <div className="mb-5">
      <SurfacePanel
        title={t("backupsPage.failures.title")}
        description={t("backupsPage.failures.description")}
        actions={<span className="text-xs text-[var(--text-muted)]">{t("backupsPage.failures.count", { count: summary.failedRecords })}</span>}
      >
          <div className="grid gap-3 md:grid-cols-2">
            {summary.failureSummary.map((item) => (
              <div key={item.category} data-inset className="p-3">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs font-semibold text-[var(--danger)]">{t(`backupsPage.failure.${item.category}.label`)}</p>
                  <StatusBadge tone="danger">{t("backupsPage.failures.itemCount", { count: item.count })}</StatusBadge>
                </div>
                {item.latestRecordPath && <p className="mt-2 text-xs text-[var(--text-muted)]">{t("backupsPage.failures.latestRecord", { path: item.latestRecordPath })}</p>}
                {item.category === "offsite" ? <OffsiteIssue t={t} diagnostic={item.latestMessage && localizeStoredSentence(item.latestMessage, locale)} /> : (
                  <>
                    <p className="mt-2 text-xs leading-5 text-[var(--text-secondary)]">{t("backupsPage.failures.remediation", { remediation: t(`backupsPage.failure.${item.category}.remediation`) })}</p>
                    {item.latestMessage && <p className="mt-1 line-clamp-2 text-xs text-[var(--text-muted)]">{localizeStoredSentence(item.latestMessage, locale)}</p>}
                  </>
                )}
              </div>
            ))}
          </div>
      </SurfacePanel>
      </div>
      ) : null}

      {canCreate && (
        <Disclosure className="mb-5" title={t("backupsPage.section.retention")} description={t("backupsPage.retention.description")}>
            <RetentionButton />
        </Disclosure>
      )}

      {canCreate && completed && (
        <Disclosure className="mb-5" title={t("backupsPage.section.migration")} description={t("backupsPage.migration.description")}>
            <MigrationWizardPanel
              canCreate={canCreate}
              completedBackups={completed.backups}
              nextCursor={completed.nextCursor}
            />
        </Disclosure>
      )}

      {canReadServers && <ServerRecoveryPoints key={session.currentTeamId ?? ""} />}
      {canCreate && <OffsitePanel t={t} locale={locale} state={offsiteState} canManageSettings={canManageSettings} failures={offsiteFailures} />}

      {canCreate && (
        <div id="schedule" className="mb-5 scroll-mt-24">
          <Disclosure title={t("backupsPage.section.schedule")} description={t("backupsPage.schedule.description")}>
            <ScheduleBackupForm />
          </Disclosure>
        </div>
      )}

      <BackupRecords
        backups={backups}
        totalRecords={summary.totalRecords}
        canCreate={canCreate}
        canRestore={canRestore}
        drills={drills}
        t={t}
        locale={locale}
      />
      <div className="flex gap-2">
        {page > 1 && <ButtonLink href="/backups" size="sm">{t("common.pagination.firstPage")}</ButtonLink>}
        {page > 2 && <ButtonLink href={`/backups?page=${page - 1}`} size="sm">{t("common.pagination.previous")}</ButtonLink>}
        {records.length > pageSize && <ButtonLink href={`/backups?page=${page + 1}`} size="sm">{t("common.pagination.next")}</ButtonLink>}
      </div>
    </PageShell>
  );
}
