"use client";


import { ActionButton, ButtonLink } from "@/components/action-button";
import { Badge, Notice } from "@/components/ui-primitives";
import { useI18n } from "@/lib/i18n/use-locale";
import { ServerCardActions } from "./server-card-actions";
import { ServerCardDirectGatewayForm } from "./server-card-actions-direct-gateway";
import { Disclosure } from "@/components/ui/disclosure";
import type { ServerOverviewDetailsProps, ServerOverviewDetailsServer } from "./server-overview-details";
import { WindowsAgentInstallPanel } from "./windows-agent-install-panel";

type DiagnosticRun = ServerOverviewDetailsProps["diagnosticRun"];

export function WindowsServerDetails({
	closeGuard,
	onConnect,
	server,
	canManageServers,
	canUseSshTerminal,
	detailsId,
	diagnosticRun,
	onRunRealtimeDiagnostics,
	commandHref,
}: {
	onConnect?: () => void;
	closeGuard?: ServerOverviewDetailsProps["closeGuard"];
	server: ServerOverviewDetailsServer;
	canManageServers: boolean;
	canUseSshTerminal: boolean;
	detailsId: string;
	diagnosticRun: DiagnosticRun;
	onRunRealtimeDiagnostics: () => void;
	commandHref?: string;
}) {
	const { t } = useI18n();
	const agentMode = server.managementMode === "AGENT";
	// Direct-mode Windows nodes probe the RDP listener (the card binds "rdp"
	// mode there); agent nodes keep metrics probing. Either way the manual
	// button stays available.
	const probeAvailable = server.enabled;
	const certificate = server.rdpCertificateSha256
		? t("serversPage.windows.certificatePinned")
		: server.rdpIgnoreCertificate
			? t("serversPage.windows.certificateIgnored")
			: t("serversPage.windows.certificateDefault");

	return (
		<div id={detailsId} role="region" aria-label={t("serverOverviewDetails.detailsOf", { name: server.name })} className="space-y-3">
			<section data-inset className="p-3">
				<h3 className="ui-title-group mb-3">{t("serverOverviewDetails.section.connectionStatus")}</h3>
				<dl className="grid gap-3 text-sm sm:grid-cols-2">
					<DetailField label={t("serversPage.windows.os")} value="Windows" />
					<DetailField label={t("serverOverviewDetails.address")} value={`${server.host}:${server.port}`} />
					<DetailField label={t("serversPage.windows.username")} value={server.username} />
					<DetailField label={t("serversPage.management.title")} value={t(agentMode ? "serversPage.management.agent" : "serversPage.management.directWindows")} />
					<DetailField label={t("serversPage.windows.domain")} value={server.rdpDomain || t("serverOverviewCard.notConfigured")} />
					<DetailField label={t("serversPage.windows.certificate")} value={certificate} />
				</dl>
				{(server.tags ?? []).length > 0 ? (
					<div className="mt-3 flex flex-wrap gap-1.5">
						{server.tags?.map((tag) => <Badge key={tag}>#{tag}</Badge>)}
					</div>
				) : null}
			</section>

			<section data-inset className="p-3">
				<h3 className="ui-title-group mb-3">{t("serverOverviewDetails.section.operationsResources")}</h3>
				<p className="text-xs leading-5 text-[var(--text-muted)]">{t(agentMode ? "serversPage.windows.agentCapabilities" : "serversPage.windows.capabilities")}</p>
				{server.storageNode ? <ButtonLink size="sm" variant="secondary" href={`/files?nodeId=${encodeURIComponent(server.storageNode.id)}`} className="mt-3">
					{t("serversPage.windows.openCloudStorage")} · {server.storageNode.basePath}
				</ButtonLink> : null}
				{server.fileDrives?.map(drive => (
					<ButtonLink key={drive.id} size="sm" variant="secondary" href={`/files?nodeId=${encodeURIComponent(drive.id)}`} className="mt-3">
						{t("serversPage.windows.openCloudStorage")} · {drive.name}
					</ButtonLink>
				))}
				{agentMode ? (
					<WindowsAgentInstallPanel
						serverId={server.id}
						hub={server.windowsAgentHub}
						agentOnline={Boolean(server.agent?.online)}
						agentVersion={server.agent?.version ?? null}
						agentLastSeenAt={server.agent?.lastSeenAt ?? null}
						agentLastError={server.agent?.lastError ?? null}
						canManageServers={server.enabled && canManageServers && !server.profileLocked}
					/>
				) : null}
				<div className="mt-3 flex flex-wrap gap-2">
					{probeAvailable ? (
						<ActionButton variant="success" onClick={onRunRealtimeDiagnostics} disabled={diagnosticRun.status === "loading"}>
							{diagnosticRun.status === "loading" ? t("serverOverviewDetails.diagnosing") : t("serverOverviewDetails.runRealtimeDiagnostics")}
						</ActionButton>
					) : null}
				</div>
				{diagnosticRun.status === "success" ? <p role="status" className="mt-3 text-xs text-[var(--success)]">{t("serverOverviewDetails.diagnosticSuccess", { summary: diagnosticRun.summary, checkedAt: diagnosticRun.checkedAt })}</p> : null}
				{diagnosticRun.status === "error" ? <Notice tone="danger" compact className="mt-3">{t("serverOverviewDetails.diagnosticFailure", { message: diagnosticRun.message, checkedAt: diagnosticRun.checkedAt })}</Notice> : null}
				{/* Same gate as the Linux details dialog: terminal-only users
						(server:ssh without server:manage) keep the RDP link and the
						OpenSSH shell button; manage actions self-gate inside
						ServerCardActions. */}
				{canManageServers || canUseSshTerminal ? (
					<div className="mt-4 border-t border-[var(--border)] pt-4">
						<ServerCardActions
							closeGuard={closeGuard}
							onSshConnect={onConnect}
							operatingSystem="WINDOWS"
							serverId={server.id}
							serverName={server.name}
							host={server.host}
							port={server.port}
							username={server.username}
							enabled={server.enabled}
							description={server.description}
							tags={server.tags}
							policyTags={server.policyTags}
							// Platform administrators only (the inventory hides policy tags from everyone else).
							canEditPolicyTags={server.canTransfer === true}
							rdpCertificateSha256={server.rdpCertificateSha256}
							rdpDomain={server.rdpDomain}
							rdpIgnoreCertificate={server.rdpIgnoreCertificate}
							managementMode={server.managementMode}
							canManageServers={canManageServers}
							profileLocked={server.profileLocked}
							canTransfer={server.canTransfer}
							teamId={server.teamId}
							canUseSshTerminal={canUseSshTerminal}
							windowsSshAvailable={server.windowsSshAvailable}
							costAutoSync={server.costAutoSync}
							costMonthlyAmount={server.costMonthlyAmount}
							costCurrency={server.costCurrency}
							costProvider={server.costProvider}
							costLastSyncedAt={server.costLastSyncedAt}
							billing={server.billing}
							storagePath={server.storageNode?.basePath ?? null}
							storageNodeId={server.storageNode?.id ?? null}
							windowsSftpPort={server.storageNode?.port ?? undefined}
							windowsSftpUsername={server.storageNode?.username ?? ""}
							commandHref={commandHref}
						/>
					</div>
				) : null}
				{canManageServers && !server.profileLocked && server.directGateway && server.storageNode ? (
					<Disclosure title={t("serverOverviewDetails.section.direct")} className="mt-3">
						<ServerCardDirectGatewayForm serverId={server.id} directGateway={server.directGateway} operatingSystem="WINDOWS" />
					</Disclosure>
				) : null}
			</section>
		</div>
	);
}

function DetailField({ label, value }: { label: string; value: string }) {
	return <div className="min-w-0"><dt className="text-xs text-[var(--text-muted)]">{label}</dt><dd className="mt-1 break-words font-medium text-[var(--text-secondary)]">{value}</dd></div>;
}
