import { sessionHasPermission } from "@/lib/auth/authorization";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { buildBackupRestoreCommand, buildPortableBackupCommand, formatBackupSize, getBackupPolicySummary, isBackupType, listBackupRecords, listCompletedBackupOptions, resolveBackupPath, summarizeBackupPolicy } from "@/lib/backup/service";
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
import { RestoreBackupButton } from "./restore-backup-button";
import { RetentionButton } from "./retention-button";
import { RetryBackupRecordButton } from "./retry-backup-record-button";
import { VoidBackupRecordButton } from "./void-backup-record-button";
import { DeleteBackupRecordButton } from "./delete-backup-record-button";
import { Download } from "@/components/icons";
import { OffsiteDryRunButton } from "./offsite-dry-run-button";
import { BackupDrillButton } from "./backup-drill-button";
import { MigrationWizardPanel } from "./migration-wizard-panel";
import { loadOffsiteConfig } from "@/lib/settings/offsite";
import { formatDateTime } from "@/lib/datetime/format";
import { getBackupTypeLabel, getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { createLogger } from "@/lib/logging";
import { Disclosure } from "@/components/ui/disclosure";
import { PageGuide } from "@/components/page-guide";
import { ButtonLink } from "@/components/action-button";

export const dynamic = "force-dynamic";

const projectRoot = config.app.appDir || process.cwd();
const logger = createLogger("backups:page");

export default async function BackupsPage({ searchParams }: { searchParams?: Promise<{ page?: string }> }) {
	const locale = await getServerLocale();
	const t: TFn = (key, vars) => translate(key, locale, vars);
	const session = await requirePagePermission("backup:read", { redirectTo: "/backups" });
	const canCreate = sessionHasPermission(session, "backup:create");
	const canRestore = sessionHasPermission(session, "backup:restore");
	const canReadServers = sessionHasPermission(session, "server:read");
	const canReadTasks = sessionHasPermission(session, "task:read");
	const canManageSettings = sessionHasPermission(session, "user:manage");
	const needsSeparatePlatformSummary = canCreate && isGlobalTeamManager(session) && session.currentTeamId !== null;
	const page = Math.max(1, Math.min(1_000_000, Number.parseInt((await searchParams)?.page ?? "", 10) || 1));
	const pageSize = 20;
	const [records, completed, platformSummary, offsiteState, coverageState] = await Promise.all([
		listBackupRecords(session, pageSize + 1, (page - 1) * pageSize),
		canCreate ? listCompletedBackupOptions(session) : null,
		needsSeparatePlatformSummary ? getBackupPolicySummary({ ...session, currentTeamId: null }) : Promise.resolve(null),
		loadOffsiteConfig()
			.then((value) => ({ value, failed: false }))
			.catch((error) => {
				logger.warn("Failed to load offsite backup config", error);
				return { value: null, failed: true };
			}),
		getLocalStorageBackupCoverage()
			.then((value) => ({ value, failed: false }))
			.catch((error): { value: LocalStorageBackupCoverage; failed: boolean } => {
				logger.warn("Failed to work out which storage directories backups hold", error);
				return { value: { uncovered: [], fullOnly: [] }, failed: true };
			}),
	]);
	const coverage = coverageState.value;
	// At most three paths are spelled out; the count says how many there are.
	const listDirectories = (directories: string[]) =>
		directories.length > 3
			? t("backupsPage.coverage.more", { paths: directories.slice(0, 3).join(t("common.listSeparator")), count: directories.length })
			: directories.join(t("common.listSeparator"));
	const offsite = offsiteState.value;
	const summary = summarizeBackupPolicy(records);
	const backups = records.slice(0, pageSize);
	// POST /api/backups/retention always cleans platform-owned backups (teamId: null);
	// keep its count aligned with that target even while a customer is selected.
	const retentionSummary = platformSummary ?? summary;
	return (
		<PageShell>
			<PageHeader eyebrow={t("backupsPage.eyebrow")} title={t("backupsPage.title")} description={t("backupsPage.description")} />
			{/* A queued or running backup finishes on its own: keep the list current until it has. */}
			<BackupsAutoRefresh active={summary.runningRecords > 0 || backups.some((backup) => isActiveBackupStatus(backup.status))} />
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

			<StatGrid cols={4}>
				<StatCard label={t("backupsPage.summary.completed")} value={String(summary.completedRecords)} detail={t("backupsPage.summary.totalRecords", { count: summary.totalRecords })} accent={summary.completedRecords > 0} accentColor="emerald" />
				<StatCard label={t("backupsPage.summary.usedSpace")} value={formatBackupSize(summary.totalCompletedSizeBytes)} detail={summary.largestCompleted ? t("backupsPage.summary.largestRecord", { type: getBackupTypeLabel(t, summary.largestCompleted.type), size: formatBackupSize(summary.largestCompleted.sizeBytes) }) : t("backupsPage.summary.largestNone")} />
				<StatCard label={t("backupsPage.summary.retentionNote")} value={String(summary.recordsOlderThan30Days)} detail={t("backupsPage.summary.retentionHint")} accent={summary.recordsOlderThan30Days > 0} accentColor="amber" />
				{/* One number per card: "异常/执行中 0 / 0" made the reader work out which figure was which. */}
				<StatCard label={t("backupsPage.summary.failed")} value={String(summary.failedRecords)} detail={t("backupsPage.summary.inProgress", { count: summary.runningRecords })} accent={summary.failedRecords > 0} accentColor="rose" />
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
				<div className="mb-5">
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
								<p className="mt-2 text-xs leading-5 text-[var(--text-secondary)]">{t("backupsPage.failures.remediation", { remediation: t(`backupsPage.failure.${item.category}.remediation`) })}</p>
								{item.latestMessage && <p className="mt-1 line-clamp-2 text-xs text-[var(--text-muted)]">{item.latestMessage}</p>}
							</div>
						))}
					</div>
			</SurfacePanel>
			</div>
			) : null}

			{canCreate && (
				<Disclosure className="mb-5" title={t("backupsPage.section.retention")} description={t("backupsPage.retention.description")}>
						<RetentionButton olderThan30Days={retentionSummary.recordsOlderThan30Days} totalRecords={retentionSummary.totalRecords} />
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

			{canCreate && (
				<Disclosure className="mb-5" title={t("backupsPage.section.offsite")} description={t("backupsPage.offsite.description")}>
					{canManageSettings ? (
						<div className="mb-3 flex justify-end">
							<ButtonLink href="/settings#offsite" size="sm" variant="secondary">{t("backupsPage.offsite.openSettings")}</ButtonLink>
						</div>
					) : null}
						{offsiteState.failed ? (
							<Notice tone="danger" compact>{t("backupsPage.offsite.loadFailed")}</Notice>
						) : offsite ? (
						<div className="grid gap-3 text-xs text-[var(--text-secondary)] md:grid-cols-2">
							<p>
								<Badge tone={offsite.enabled ? "emerald" : "neutral"} className="mr-2">
									{offsite.enabled ? t("backupsPage.offsite.status.enabled") : t("backupsPage.offsite.status.disabled")}
								</Badge>
								{t("backupsPage.offsite.provider", { provider: offsite.provider })}
							</p>
							{offsite.bucket && <p>{t("backupsPage.offsite.bucket", { bucket: offsite.bucket })}</p>}
							{offsite.region && <p>{t("backupsPage.offsite.region", { region: offsite.region })}</p>}
							<p>{t("backupsPage.offsite.window", { hour: offsite.dailyWindowHour })}</p>
							<p>{t("backupsPage.offsite.retention", { days: offsite.retentionDays })}</p>
						</div>
					) : (
						<p className="text-xs text-[var(--text-muted)]">{t("backupsPage.offsite.dryRunNever")}</p>
					)}
					<div className="mt-3">
						<OffsiteDryRunButton />
					</div>
				</Disclosure>
			)}

			{canCreate && (
				<div id="schedule" className="mb-5 scroll-mt-24">
					<Disclosure title={t("backupsPage.section.schedule")} description={t("backupsPage.schedule.description")}>
						<ScheduleBackupForm />
					</Disclosure>
				</div>
			)}

			<ListPanel
				title={t("backupsPage.records.title")}
				description={t("backupsPage.records.count", { count: backups.length })}
				count={backups.length}
				empty={backups.length === 0 ? <EmptyState title={t("backupsPage.records.empty")} text={t("backupsPage.records.emptyHint")} /> : undefined}
			>
					{backups.map((b) => (
						<ListRow key={b.id}>
							<div className="flex items-center justify-between gap-3">
								<div>
									<h3 className="ui-title-group">{t("backupsPage.records.typeStatus", { type: getBackupTypeLabel(t, b.type), status: getDomainStatusLabel(t, b.status) })}</h3>
									<p className="mt-1 text-xs text-[var(--text-muted)]">{t("backupsPage.records.pathTime", { path: b.filePath, time: formatDateTime(b.createdAt, locale) })}</p>
								</div>
								<Badge>{b.creator?.displayName || b.creator?.username || t("backupsPage.records.creatorSystem")}</Badge>
							</div>
							<div className="mt-2 flex flex-wrap gap-3 text-xs text-[var(--text-muted)]">
								<span>{t("backupsPage.records.size", { size: formatBackupSize(b.fileSize) })}</span>
								<span>{b.completedAt ? t("backupsPage.records.completedAt", { time: formatDateTime(b.completedAt, locale) }) : t("backupsPage.records.notCompleted")}</span>
								{b.errorMessage && <span className="text-[var(--danger)]">{t("backupsPage.records.error", { message: localizeStoredSentence(b.errorMessage, locale) })}</span>}
							</div>
							{b.note && <p className="mt-2 text-xs text-[var(--text-muted)]">{b.note}</p>}
							{canRestore || canCreate ? (
								<div className="mt-3 flex flex-wrap items-start gap-2">
									{canRestore ? <RestoreBackupButton backupId={b.id} backupType={b.type} disabled={b.status !== "COMPLETED"} /> : null}
									{canRestore ? <BackupDrillButton backupId={b.id} disabled={b.status !== "COMPLETED"} /> : null}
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
							{b.status !== "COMPLETED" && (canRestore || canCreate) ? (
								<p className="mt-2 flex flex-wrap gap-x-2 text-xs text-[var(--text-muted)]">
									{b.status === "VOIDED" ? <span>{t("backupsPage.records.voidedLabel")}</span> : null}
									{canRestore ? <span>{t("backupsPage.records.restoreHint")}</span> : null}
									{canCreate ? <span>{t("backupsPage.records.voidHint")}</span> : null}
								</p>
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
			<div className="flex gap-2">
				{page > 1 && <ButtonLink href="/backups" size="sm">{t("common.pagination.firstPage")}</ButtonLink>}
				{page > 2 && <ButtonLink href={`/backups?page=${page - 1}`} size="sm">{t("common.pagination.previous")}</ButtonLink>}
				{records.length > pageSize && <ButtonLink href={`/backups?page=${page + 1}`} size="sm">{t("common.pagination.next")}</ButtonLink>}
			</div>
		</PageShell>
	);
}
