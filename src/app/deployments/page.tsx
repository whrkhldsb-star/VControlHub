import { canReadCommandBody } from "@/lib/command/visibility";
import { firstSearchParams } from "@/lib/http/first-search-param";
import { deploymentRunTeamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { PageGuide } from "@/components/page-guide";
import { commandRequestHref } from "@/lib/ui/deep-links";
import Link from "next/link";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { canRollbackSourceCommand, canSelfApproveDeployments, listDeploymentRuns, listDeploymentTemplates } from "@/lib/deployment/service";
import { isGlobalTeamManager } from "@/lib/auth/team-scope";
import { OperationLiveRefresh } from "@/app/operation-tasks/operation-live-refresh";
import { CommandOutputButton } from "@/app/operation-tasks/command-output-button";
import { PageShell, EmptyState, PageHeader, ListPanel, ListRow, SurfacePanel } from "@/components/page-shell";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { Notice } from "@/components/ui-primitives";
import { DeploymentLaunchForm } from "./deployment-launch-form";
import { DeploymentExportPanel } from "./deployment-export-panel";
import { ResendDeployButton } from "./resend-deploy-button";
import { RollbackDeployButton } from "./rollback-deploy-button";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { formatDateTime } from "@/lib/datetime/format";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { Disclosure } from "@/components/ui/disclosure";

import { ButtonLink } from "@/components/action-button";
import { localizeBuiltinTemplate } from "@/lib/command-template/builtin-labels";
export const dynamic = "force-dynamic";

/** One mapping for every deployment/rollback status pill on this page. */
function deploymentStatusTone(status: string): StatusTone {
	if (["COMPLETED", "SUCCESS", "SUCCEEDED"].includes(status)) return "success";
	if (["FAILED", "CANCELLED", "REJECTED"].includes(status)) return "danger";
	if (["RUNNING", "APPROVED"].includes(status)) return "accent";
	return "warning";
}

function deploymentNextStep(status: string, tr: (key: string) => string) {
	if (status === "PENDING_APPROVAL") return tr("deploymentsPage.page.status.nextApproval");
	if (["APPROVED", "RUNNING"].includes(status)) return tr("deploymentsPage.page.status.nextExecution");
	if (["COMPLETED", "SUCCESS", "SUCCEEDED"].includes(status)) return tr("deploymentsPage.page.status.nextDone");
	if (["FAILED", "CANCELLED", "REJECTED"].includes(status)) return tr("deploymentsPage.page.status.nextFailed");
	return tr("deploymentsPage.page.status.nextUnknown");
}

const RUNS_PAGE_SIZE = 20;
/** A run in one of these has not finished: the page keeps itself current while any is on it. */
const ACTIVE_DEPLOYMENT_STATUSES = new Set(["PENDING", "PENDING_APPROVAL", "APPROVED", "RUNNING", "CANCELLING"]);

export default async function DeploymentsPage({ searchParams }: { searchParams?: Promise<{ error?: string; success?: string; deploymentId?: string; page?: string }> }) {

	const session = await requirePagePermission("deploy:read", { redirectTo: "/deployments" });
	const locale = await getServerLocale();
	const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
	const canRun = sessionHasPermission(session, "deploy:run");
	const canCreateCommand = sessionHasPermission(session, "command:create") && sessionHasPermission(session, "server:read");
	const canReadServers = sessionHasPermission(session, "server:read");
	const canExport = sessionHasPermission(session, "deploy:export");
	const canReadCommands = sessionHasPermission(session, "command:read");
	const params = firstSearchParams(await searchParams);
	const pageParam = params?.page ?? "1";
	const requestedPage = /^\d+$/.test(pageParam) ? Number(pageParam) : 1;
	const page = Math.min(
		Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1,
		10_000,
	);
	// Echoed straight from ?error=, so anyone can craft a link that puts arbitrary
	// text inside this page's own danger banner. Keep the server's message but bound
	// it, so a crafted link cannot paste a paragraph of fake system copy.
	const formError = params?.error?.slice(0, 300);
	const formSuccess = params?.success === "1" || params?.success === "true";
	const canReadBodies = (owner: string | null) => sessionHasPermission(session, "command:read") &&
		canReadCommandBody(session.userId, owner, sessionHasPermission(session, "command:approve"));
	const [canSelfApprove, runs, templates] = await Promise.all([
		canRun ? canSelfApproveDeployments(session) : Promise.resolve(false),
		listDeploymentRuns(session, {
			skip: (page - 1) * RUNS_PAGE_SIZE,
			take: RUNS_PAGE_SIZE + 1,
		}),
		listDeploymentTemplates(session).then((rows) => rows.map((row) => localizeBuiltinTemplate(row, (key) => t(key, locale)))),

	]);
	const hasNextPage = runs.length > RUNS_PAGE_SIZE;
	const visibleRuns = runs.slice(0, RUNS_PAGE_SIZE).map(run => ({
		...run, showBody: canReadBodies(run.createdBy),
	}));
	const rawRequestedId = typeof params?.deploymentId === "string" ? params.deploymentId.trim() : "";
	const requestedId = rawRequestedId && rawRequestedId.length <= 64 ? rawRequestedId : undefined;
	const onPage = visibleRuns.find(run => run.id === requestedId);
	const rawRequested = requestedId && !onPage ? await prisma.deploymentRun.findFirst({
		where: { id: requestedId, ...deploymentRunTeamWhere(session) }, include: { template: true, snapshot: true, commandRequest: { select: { status: true } } },
	}) : null;
	let requested = rawRequested;
	if (rawRequested) {
		const rawIds = [...new Set([...rawRequested.serverIds, ...(rawRequested.snapshot?.serverIds ?? [])])];
		let readable = new Set<string>();
		if (canReadServers && rawIds.length > 0) {
			const visible = await prisma.server.findMany({
				where: { id: { in: rawIds }, teamId: rawRequested.teamId, ...serverTeamWhere(session) },
				select: { id: true },
			});
			readable = new Set(visible.map((s) => s.id));
		}
		requested = {
			...rawRequested,
			serverIds: rawRequested.serverIds.filter((id) => readable.has(id)),
			...(rawRequested.snapshot
				? { snapshot: { ...rawRequested.snapshot, serverIds: rawRequested.snapshot.serverIds.filter((id) => readable.has(id)) } }
				: {}),
		};
	}
	const hasActiveRuns = visibleRuns.some((run) => ACTIVE_DEPLOYMENT_STATUSES.has(run.status)
		|| (run.rollbackAttempts ?? []).some((attempt) => ACTIVE_DEPLOYMENT_STATUSES.has(attempt.status)));
	const latestRun = requestedId ? onPage ?? (requested && { ...requested, showBody: canReadBodies(requested.createdBy) }) : page === 1 ? visibleRuns[0] : undefined;
	return (
		<PageShell>
			{/* An approved deployment moves to running and then to its result without a reload. */}
			<OperationLiveRefresh active={hasActiveRuns} />
			<PageHeader eyebrow={tr("deploymentsPage.page.eyebrow")} title={tr("deploymentsPage.page.title")} description={tr("deploymentsPage.page.description")}>
				{canCreateCommand && <ButtonLink href="/commands">{tr("deploymentsPage.oneOff")}</ButtonLink>}
			</PageHeader>

			<PageGuide className="mb-5" title={tr("deploymentsPage.page.howItWorks.title")} summary={tr("deploymentsPage.page.howItWorks.auditNote")}
				steps={[1, 2, 3, 4, 5].map(step => <span key={step}><strong>{tr(`deploymentsPage.page.howItWorks.step${step}.title`)}</strong> · {tr(`deploymentsPage.page.howItWorks.step${step}.desc`)}</span>)} />
			{formError && (
				<Notice tone="danger" className="mb-6">{tr("deploymentsPage.page.submitFailed")}{formError}</Notice>
			)}
			{formSuccess && !formError && latestRun && (
				<Notice tone="success" className="mb-6">{tr("deploymentsPage.page.submitSuccess")}</Notice>
			)}
			{canRun && canReadServers && (
				<div className="mb-5">
					<SurfacePanel title={tr("deploymentsPage.page.launchSection.title")} description={tr("deploymentsPage.page.launchSection.desc")}>
						<DeploymentLaunchForm canCreateCommand={canCreateCommand} canManagePolicy={isGlobalTeamManager(session)} templates={templates.map(row => ({
							id: row.id, name: row.name, description: row.description,
							command: (row.isBuiltin || canReadBodies(row.createdById)) ? row.command : "", variables: row.variables,
						}))} />
					</SurfacePanel>
				</div>
			)}
			{canExport && (
				<Disclosure className="mb-5" title={tr("deploymentsPage.page.exportSection")}>
					<DeploymentExportPanel />
				</Disclosure>
			)}
			{(canRun || requestedId) && latestRun && (
				<section data-card className="mb-5 p-5">
					<div className="flex flex-wrap items-start justify-between gap-3">
						<div>
							<p className="text-xs font-medium text-[var(--text-muted)]">{requestedId ? latestRun.id : tr("deploymentsPage.page.latestDeploy.eyebrow")}</p>
							<h2 className="ui-title-section mt-1">{!requestedId && tr("deploymentsPage.page.latestDeploy.heading")}{latestRun.template.name}</h2>
							<p className="mt-1 text-xs text-[var(--text-secondary)]">{tr("deploymentsPage.page.latestDeploy.meta", { count: String(latestRun.serverIds.length), date: formatDateTime(latestRun.createdAt, locale), snapshot: latestRun.snapshotId || tr("deploymentsPage.page.latestDeploy.snapshotPending") })}</p>
						</div>
						<StatusBadge tone={deploymentStatusTone(latestRun.status)} size="md">{getDomainStatusLabel(tr, latestRun.status)}</StatusBadge>
					</div>
					{latestRun.showBody && <code data-inset="" className="mt-4 block max-h-24 overflow-auto p-3 font-mono text-xs text-[var(--text-secondary)]">{latestRun.snapshot?.rollbackCommand || tr("deploymentsPage.page.latestDeploy.noRollback")}</code>}
					<div className="mt-4 flex flex-wrap items-center gap-3">
						{canRun && <RollbackDeployButton runId={latestRun.id} templateName={latestRun.template.name} canSelfApprove={canSelfApprove} disabled={!latestRun.snapshot?.rollbackCommand || !canRollbackSourceCommand(latestRun.commandRequest, latestRun.status)} />}
						{canRun && latestRun.showBody && <ResendDeployButton
							templateId={latestRun.templateId}
							variables={latestRun.variables as Record<string, string> | null}
							serverIds={latestRun.serverIds}
							reason={tr("deploymentsPage.resend.reasonLatest", { name: latestRun.template.name })}
							label={tr("deploymentsPage.launch.title")}
						/>}
						<span className="text-xs text-[var(--text-muted)]">{tr("deploymentsPage.page.latestDeploy.help")}</span>
						<span className="text-xs text-[var(--text-secondary)]">{deploymentNextStep(latestRun.status, tr)}</span>
						{latestRun.commandRequestId && canReadCommands ? (
							<CommandOutputButton commandRequestId={latestRun.commandRequestId} canCreateCommands={canCreateCommand} size="xs" />
						) : null}
						{latestRun.commandRequestId ? (
							<Link href={commandRequestHref(latestRun.commandRequestId)} className="text-xs font-medium text-[var(--accent)] underline underline-offset-2">
								{tr("deploymentsPage.page.status.viewApproval")}
							</Link>
						) : null}
					</div>
				</section>
			)}
			<ListPanel
				title={tr("deploymentsPage.page.runsSection.title")}
				count={visibleRuns.length}
				empty={
					visibleRuns.length === 0 ? <EmptyState text={tr(canRun ? "deploymentsPage.page.runsSection.empty" : "deploymentsPage.readOnlyEmpty")} /> : undefined}
			>{visibleRuns.map((r) => (
						<ListRow key={r.id}>
							<div className="flex items-center justify-between gap-3">
								<div>
									<h3 className="ui-title-group">{r.template.name}</h3>
									<p className="mt-1 text-xs text-[var(--text-muted)]">{tr("deploymentsPage.page.runsSection.meta", { count: String(r.serverIds.length), date: formatDateTime(r.createdAt, locale), request: r.commandRequestId || tr("deploymentsPage.page.runsSection.requestPending") })}</p>
								</div>
								<StatusBadge tone={deploymentStatusTone(r.status)}>{getDomainStatusLabel(tr, r.status)}</StatusBadge>
							</div>
							<p className="mt-2 text-xs text-[var(--text-secondary)]">{deploymentNextStep(r.status, tr)}</p>
							{r.showBody && <code className="ui-mono mt-3 block overflow-auto rounded-md bg-[var(--surface-elevated)] p-3 text-xs text-[var(--text-secondary)]">{r.renderedCommand}</code>}
							{r.showBody && r.snapshot?.rollbackCommand && <code className="ui-mono mt-2 block overflow-auto rounded-md bg-[var(--surface-elevated)] p-3 text-xs text-[var(--text-secondary)]">{tr("deploymentsPage.page.runsSection.rollback")}{r.snapshot.rollbackCommand}</code>}
							{r.rollbackAttempts?.length > 0 && (
								<div className="mt-2 text-xs text-[var(--text-muted)]">
									{tr("deploymentsPage.page.runsSection.rollbackMeta", { status: getDomainStatusLabel(tr, r.rollbackAttempts[0]!.status), request: r.rollbackAttempts[0]!.commandRequestId || tr("deploymentsPage.page.runsSection.requestPending"), date: formatDateTime(r.rollbackAttempts[0]!.createdAt, locale) })}
								</div>
							)}
							{r.showBody && r.errorMessage && <p className="mt-2 text-xs text-[var(--danger)]">{r.errorMessage}</p>}
							{canRun && (
								<div className="mt-3 flex flex-wrap gap-2">
									<RollbackDeployButton runId={r.id} templateName={r.template.name} canSelfApprove={canSelfApprove} disabled={!r.snapshot?.rollbackCommand || !canRollbackSourceCommand(r.commandRequest, r.status)} />
									{r.showBody && <ResendDeployButton
										templateId={r.templateId}
										variables={r.variables as Record<string, string> | null}
										serverIds={r.serverIds}
										reason={tr("deploymentsPage.resend.reasonFromRecord", { name: r.template.name })}
										label={tr("deploymentsPage.resend.triggerBtn")}
									/>}
								</div>
							)}
							{r.commandRequestId ? (
								<div className="mt-2 flex flex-wrap items-center gap-3">
									{canReadCommands ? <CommandOutputButton commandRequestId={r.commandRequestId} canCreateCommands={canCreateCommand} size="xs" /> : null}
									<Link href={commandRequestHref(r.commandRequestId)} className="inline-flex text-xs font-medium text-[var(--accent)] underline underline-offset-2">
										{tr("deploymentsPage.page.status.viewApproval")}
									</Link>
								</div>
							) : null}
						</ListRow>
					))}
				{page > 1 || hasNextPage ? (
					<div className="flex items-center justify-between border-t border-[var(--border)] px-4 py-3 sm:px-5">
						{page > 1 ? (
							<ButtonLink
								size="sm"
								variant="secondary"
								href={`/deployments?page=${page - 1}`}>
								{tr("common.pagination.previous")}
			</ButtonLink>
						) : (
							<span />
						)}
						<span className="text-xs text-[var(--text-muted)]">{page}</span>
						{hasNextPage ? (
							<ButtonLink
								size="sm"
								variant="secondary"
								href={`/deployments?page=${page + 1}`}
							>
								{tr("common.pagination.next")}
							</ButtonLink>
						) : (
							<span />
						)}
					</div>
				) : null}
			</ListPanel>
		</PageShell>
	);
}
