"use client";

import { ServerCardActions } from "./server-card-actions";
import { ServerCardDirectGatewayForm } from "./server-card-actions-direct-gateway";
import { ServerBillingRows } from "./server-billing-rows";
import { InfoRow } from "./server-overview-detail-sections";
import type { ServerOverviewDetailsProps } from "./server-overview-details";
import { ServerLatestCommands, ServerStateSection } from "./server-state-section";
import { WindowsAgentInstallPanel } from "./windows-agent-install-panel";
import { Disclosure } from "@/components/ui/disclosure";
import { useI18n } from "@/lib/i18n/use-locale";
import { serverServicesHref } from "@/lib/ui/deep-links";
import { nativeWindowsAgentRelease } from "@/lib/server/agent/native-release";
import { isAgentOutdated, isNativeAgentOutdated } from "@/lib/server/agent-version";

/** A Windows server's details, in the order of a Linux one's: its actions, its state, its Agent, and the rest folded. */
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
}: Omit<ServerOverviewDetailsProps, "directLabel">) {
	const { t } = useI18n();
	const agentOnline = Boolean(server.agent?.online);
	const agentVersion = server.agent?.version ?? null;
	const agentOutdated = isAgentOutdated(agentVersion, "windows") || isNativeAgentOutdated(agentVersion, nativeWindowsAgentRelease()?.version);
	const certificate = server.rdpCertificateSha256
		? t("serversPage.windows.certificatePinned")
		: server.rdpIgnoreCertificate
			? t("serversPage.windows.certificateIgnored")
			: t("serversPage.windows.certificateDefault");

	return (
		<div id={detailsId} role="region" aria-label={t("serverOverviewDetails.detailsOf", { name: server.name })} className="space-y-3">
			{/* Terminal-only users (server:ssh without server:manage) keep the remote desktop and the OpenSSH shell; the
			    profile's changes gate themselves inside. */}
			{canManageServers || canUseSshTerminal || commandHref || server.enabled ? (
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
					terminalSize="sm"
					terminalBlock={false}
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
					servicesHref={serverServicesHref(server.id)}
				/>
			) : null}

			<ServerStateSection server={server} diagnosticRun={diagnosticRun} onRunRealtimeDiagnostics={onRunRealtimeDiagnostics} />

			{/* Open while there is something to do about it: it is not connected, or a newer one is offered. */}
			{server.managementMode === "AGENT" ? (
				<Disclosure
					title={t("serversPage.management.agent")}
					description={t(!agentOnline ? "serversPage.windows.agentNotConnected" : agentOutdated ? "serversPage.windows.agentUpdateAvailable" : "serversPage.windows.agentConnected")}
					defaultOpen={!agentOnline || agentOutdated}
				>
					<WindowsAgentInstallPanel
						serverId={server.id}
						hub={server.windowsAgentHub}
						agentOnline={agentOnline}
						agentVersion={agentVersion}
						agentLastSeenAt={server.agent?.lastSeenAt ?? null}
						agentLastError={server.agent?.lastError ?? null}
						canManageServers={server.enabled && canManageServers && !server.profileLocked}
					/>
				</Disclosure>
			) : null}

			{canManageServers && !server.profileLocked && server.directGateway && server.storageNode ? (
				<Disclosure title={t("serverOverviewDetails.section.direct")}>
					<ServerCardDirectGatewayForm serverId={server.id} directGateway={server.directGateway} operatingSystem="WINDOWS" />
				</Disclosure>
			) : null}

			{server.billing ? (
				<Disclosure title={t("serverOverviewDetails.section.cost")}>
					<div className="grid gap-2 text-sm"><ServerBillingRows billing={server.billing} /></div>
				</Disclosure>
			) : null}

			<Disclosure title={t("serverOverviewDetails.section.diagnosis")}>
				<div className="space-y-3">
					<p className="text-xs leading-5 text-[var(--text-muted)]">{t(server.managementMode === "AGENT" ? "serversPage.windows.agentCapabilities" : "serversPage.windows.capabilities")}</p>
					<div className="grid gap-2 text-sm">
						<InfoRow label={t("serversPage.windows.os")} value="Windows" />
						<InfoRow label={t("serversPage.windows.domain")} value={server.rdpDomain || t("serverOverviewCard.notConfigured")} />
						<InfoRow label={t("serversPage.windows.certificate")} value={certificate} />
						{server.storageNode ? <InfoRow label={t("serverOverviewDetails.relatedStorage")} value={`${server.storageNode.name} · ${server.storageNode.basePath}`} /> : null}
					</div>
					<ServerLatestCommands commands={server.latestCommands} />
				</div>
			</Disclosure>
		</div>
	);
}
