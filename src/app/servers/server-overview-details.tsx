/**
 * Real `ServerOverviewDetails` component.
 *
 * The expanded "查看详情" panel (actions, state, and backups, direct
 * access, cost and diagnosis folded away) only
 * renders when the user clicks the toggle. Routing it through
 * `next/dynamic` defers that chunk's `ServerCardActions` import
 * graph (and its server-action / form wiring) until that
 * interaction. The stub preserves the panel's outer footprint so
 * the parent card doesn't visibly shift when the chunk arrives.
 *
 * `ssr: false` is correct: the panel is a pure client-side
 * interaction surface with no value in pre-rendering. Stub
 * preserves vertical space so a slow chunk doesn't make the
 * collapsed card look broken.
 */
"use client";

import Link from "next/link";
import { type ReactNode } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { folderHref, serverServicesHref } from "@/lib/ui/deep-links";
import { ServerCardActions } from "./server-card-actions";
import { VpsBackupSection } from "./vps-backup-section";
import { getDirectGatewayRepairAdvice } from "./direct-gateway-advice";
import { DirectGatewayAdviceList, DirectGatewayHealthyDetail, InfoRow, OsDialectSection } from "./server-overview-detail-sections";
import { Disclosure } from "@/components/ui/disclosure";
import { ServerCardDirectGatewayForm } from "./server-card-actions-direct-gateway";
import { StatusBadge } from "@/components/status-badge";
import { serverConnectionLabel, serverConnectionSummary } from "./server-labels";
import type { ServerBillingDto } from "@/lib/server/billing-form";
import type { ServerSyncTargetAuth } from "@/lib/sync/target-auth";
import { ServerBillingRows } from "./server-billing-rows";
import { ServerAgentReinstall } from "./server-agent-reinstall";
import { ServerSetupStatus } from "./server-setup-status";
import { ServerLatestCommands, ServerStateSection } from "./server-state-section";
import { formatDateTime } from "@/lib/datetime/format";

export type ServerOverviewDetailsServer = {
	operatingSystem?: string;
	rdpDomain?: string;
	rdpIgnoreCertificate?: boolean;
	rdpCertificateSha256?: string;
	id: string;
	name: string;
	host: string;
	port: number;
	username: string;
	description?: string | null;
	tags?: string[] | null;
	/** Admin-only approval-policy selector tags (empty for customer accounts). */
	policyTags?: string[] | null;
	enabled: boolean;
	onboardingStatus?: string;
	onboardingLastError?: string | null;
	connectionType: "SSH_KEY" | "PASSWORD";
	managementMode: "DIRECT" | "AGENT";
	hasSshCredential?: boolean;
	windowsSshAvailable?: boolean;
	windowsAgentHub?: { origin: string; local: boolean } | null;
	fileDrives?: Array<{ id: string; name: string }>;
	capabilities?: Partial<Record<"metrics" | "command" | "storage" | "fileRead" | "fileWrite", { at: string; channel: string } | null>>;
	agent?: { online: boolean; lastSeenAt: string | null; metricsAt: string | null; version: string | null; capabilities: string[]; lastError: string | null };
	pendingCommandCount: number;
	targetCount: number;
	latestCommands: Array<{
		id: string;
		title: string;
		initiatedByType: string;
		requestStatus: string;
		targetStatus: string;
		executionChannel?: string | null;
		fallbackReason?: string | null;
		outcomeUnknown?: boolean;
	}>;
	sshKeyId?: string | null;
	sshKey: { name: string; fingerprint?: string | null } | null;
	storageNode?: { id: string; name: string; basePath: string; host?: string | null; port?: number | null; username?: string | null } | null;
	directGateway?: {
		enabled: boolean;
		publicUrl: string | null;
		port: number;
		// 节点监听地址 + 解析的传输协议，UI 用作 risk banner 输入
		bindAddress?: string | null;
		publicProtocol?: "http" | "https" | "unknown" | null;
	} | null;
	// OS dialect + info for display and dialect-aware operations
	osDialect?: string | null;
	osInfo?: string | null;
	/** How sync logs in to this server as a target. */
	syncTargetAuth?: ServerSyncTargetAuth;
	// Monthly VPS cost auto-sync settings
	costAutoSync?: boolean;
	costMonthlyAmount?: string | null;
	costCurrency?: "CNY" | "USD" | "EUR" | "JPY" | "HKD";
	costProvider?: string | null;
	costLastSyncedAt?: string | null;
	billing?: ServerBillingDto | null;
	origin?: "PLATFORM" | "CUSTOMER";
	/** Customer name, shown to administrators. */
	teamName?: string | null;
	/** Platform-assigned server viewed by a customer account: no edit, toggle or delete. */
	profileLocked?: boolean;
	/** Viewer is a platform administrator who may move the server between customers. */
	canTransfer?: boolean;
	teamId?: string | null;
};

export type ServerOverviewDetailsProps = {
	closeGuard?: React.Ref<(close: () => void) => void>;
	onConnect?: () => void;
	server: ServerOverviewDetailsServer;
	canManageServers: boolean;
	canUseSshTerminal: boolean;
	directLabel: string;
	detailsId: string;
	diagnosticRun:
		| { status: "idle" }
		| { status: "loading" }
		| { status: "success"; summary: string; checkedAt: string }
		/** `unmanageable`: the host answered the probe, but SSH or the Agent did not (`isUnmanageable`). */
		| { status: "error"; message: string; checkedAt: string; unmanageable?: boolean };
	onRunRealtimeDiagnostics: () => void;
	/** Where "Run a command" on this server leads; absent when the viewer may not start commands. */
	commandHref?: string;
};

export function ServerOverviewDetails({
	closeGuard,
	onConnect,
	server,
	canManageServers,
	canUseSshTerminal,
	directLabel,
	detailsId,
	diagnosticRun,
	onRunRealtimeDiagnostics,
	commandHref,
}: ServerOverviewDetailsProps) {
	const { t, locale } = useI18n();
	const directGatewayAdvice = getDirectGatewayRepairAdvice(t, {
		directGateway: server.directGateway ?? null,
		serverEnabled: server.enabled,
		hasStorageNode: !!server.storageNode,
		pendingCommandCount: server.pendingCommandCount,
		canManageServers,
	});
	const agentOnly = server.managementMode === "AGENT" && server.hasSshCredential === false;
	const directGatewayHealthy = directGatewayAdvice.length === 0;
	const diagnosticItems: Array<{
		label: string;
		status: string;
		tone: "success" | "warning" | "info";
		detail: ReactNode;
		href: string | null;
	}> = [
		{
			label: t("serverOverviewDetails.sshInteractive"),
			status: server.enabled && canUseSshTerminal && server.hasSshCredential !== false
				? t("serverOverviewDetails.verifiable")
				: server.hasSshCredential === false
					? serverConnectionLabel(server, t)
				: server.enabled
					? t("serverOverviewDetails.missingPermission")
					: t("serverOverviewDetails.nodeDisabled"),
			tone: server.enabled && canUseSshTerminal && server.hasSshCredential !== false ? "success" : "warning",
			detail: server.hasSshCredential === false
				? t(agentOnly ? "serversPage.management.agentOnlySshHint" : "backend.server.directRequiresCredential")
				: server.enabled
				? t("serverOverviewDetails.sshInteractiveDetail")
				: t("serverOverviewDetails.enableNodeFirst"),
			href: null,
		},
		{
			label: t("serverOverviewDetails.sftpManagement"),
			status: server.storageNode ? t("serverOverviewDetails.bound") : t("serverOverviewDetails.unbound"),
			tone: server.storageNode ? "success" : "warning",
			detail: server.storageNode
				? t("serverOverviewDetails.sftpDetail", { name: server.storageNode.name, path: server.storageNode.basePath })
				: t("serverOverviewDetails.sftpUnboundDetail"),
			href: server.storageNode
				? folderHref(server.storageNode.id)
				: null,
		},
		{
			label: t("serverOverviewDetails.directGateway"),
			status: server.directGateway?.enabled ? t("serverOverviewDetails.configured") : t("serverOverviewDetails.websiteRelay"),
			tone: server.directGateway?.enabled ? "success" : "info",
			detail: directGatewayHealthy ? (
				<DirectGatewayHealthyDetail
					t={t}
					statusLabel={directLabel}
					publicUrl={server.directGateway?.publicUrl ?? null}
				/>
			) : (
				<DirectGatewayAdviceList t={t} advice={directGatewayAdvice} />
			),
			href: server.directGateway?.publicUrl ?? null,
		},
		{
			label: t("serverOverviewDetails.commandApprovalQueue"),
			status:
				server.pendingCommandCount > 0
					? t("serverOverviewDetails.pendingCount", { count: server.pendingCommandCount })
					: t("serverOverviewDetails.noPending"),
			tone: server.pendingCommandCount > 0 ? "warning" : "success",
			detail:
				server.pendingCommandCount > 0
					? t("serverOverviewDetails.pendingDetail")
					: t("serverOverviewDetails.noPendingDetail"),
			href: server.pendingCommandCount > 0 ? "/requests" : null,
		},
	];

	const canEditProfile = canManageServers && !server.profileLocked;
	return (
		<div
			id={detailsId}
			role="region"
			aria-label={t("serverOverviewDetails.detailsOf", { name: server.name })}
			className="space-y-3"
		>
			{server.enabled && server.onboardingStatus === "NEEDS_ATTENTION" && (
				<ServerSetupStatus server={server} canRepair={canEditProfile} />
			)}
			{/* What one comes for first: open it, run a command, change it (behind "⋯"). */}
			{canManageServers || canUseSshTerminal || commandHref || server.enabled ? (
				<ServerCardActions
					closeGuard={closeGuard}
					onSshConnect={onConnect}
					serverId={server.id}
					serverName={server.name}
					host={server.host}
					port={server.port}
					enabled={server.enabled}
					canManageServers={canManageServers}
					profileLocked={server.profileLocked}
					canTransfer={server.canTransfer}
					teamId={server.teamId}
					canUseSshTerminal={canUseSshTerminal && server.hasSshCredential !== false}
					commandHref={commandHref}
					servicesHref={serverServicesHref(server.id)}
					terminalSize="sm"
					terminalBlock={false}
					username={server.username}
					connectionType={server.connectionType}
					sshKeyId={server.sshKeyId}
					managementMode={server.managementMode}
					hasSshCredential={server.hasSshCredential}
					description={server.description}
					tags={server.tags}
					policyTags={server.policyTags}
					// Platform administrators only (the inventory hides policy tags from everyone else).
					canEditPolicyTags={server.canTransfer === true}
					costAutoSync={server.costAutoSync}
					costMonthlyAmount={server.costMonthlyAmount}
					costCurrency={server.costCurrency}
					costProvider={server.costProvider}
					costLastSyncedAt={server.costLastSyncedAt}
					billing={server.billing}
					storagePath={server.storageNode?.basePath ?? null}
					storageNodeId={server.storageNode?.id ?? null}
					syncTargetAuth={server.syncTargetAuth}
				/>
			) : null}

			<ServerStateSection server={server} diagnosticRun={diagnosticRun} onRunRealtimeDiagnostics={onRunRealtimeDiagnostics} />

			{/* VPS remote backup: POSIX shell presets, Linux nodes only. */}
			{server.operatingSystem !== "WINDOWS" ? (
				<Disclosure title={t("vpsBackup.sectionTitle")}>
					<VpsBackupSection serverId={server.id} serverName={server.name} canManage={canManageServers} />
				</Disclosure>
			) : null}

			<Disclosure title={t("serverOverviewDetails.section.direct")} description={directLabel}>
				<div className="space-y-3">
					<div className="text-xs leading-5 text-[var(--text-muted)]">
						{directGatewayHealthy ? (
							<DirectGatewayHealthyDetail t={t} statusLabel={directLabel} publicUrl={server.directGateway?.publicUrl ?? null} />
						) : (
							<DirectGatewayAdviceList t={t} advice={directGatewayAdvice} />
						)}
					</div>
					{canEditProfile && server.directGateway ? (
						<ServerCardDirectGatewayForm serverId={server.id} directGateway={server.directGateway} operatingSystem={server.operatingSystem} />
					) : null}
				</div>
			</Disclosure>

			{server.billing ? (
				<Disclosure title={t("serverOverviewDetails.section.cost")}>
					<div className="grid gap-2 text-sm"><ServerBillingRows billing={server.billing} /></div>
				</Disclosure>
			) : null}

			<Disclosure title={t("serverOverviewDetails.section.diagnosis")}>
				<div className="space-y-3">
					<div className="space-y-2 text-sm">
						<InfoRow label={t("serverOverviewDetails.sshKey")} value={server.sshKey ? server.sshKey.name : t("serverOverviewDetails.notConfigured")} />
						{server.sshKey?.fingerprint ? (
							<p className="truncate text-xs text-[var(--text-muted)]" title={server.sshKey.fingerprint}>
								{t("serverOverviewDetails.fingerprint", { fingerprint: server.sshKey.fingerprint })}
							</p>
						) : null}
						<InfoRow
							label={t("serverOverviewDetails.relatedStorage")}
							value={server.storageNode ? `${server.storageNode.name} · ${server.storageNode.basePath}` : server.fileDrives?.length ? "Agent" : t("serverOverviewDetails.unbound")}
						/>
						{server.fileDrives?.map((drive) => <Link key={drive.id} href={folderHref(drive.id)} className="block text-sm underline">
							Agent · {drive.name}
						</Link>)}
						<InfoRow label={t("serverOverviewDetails.totalCommandTargets")} value={String(server.targetCount)} />
						<InfoRow label={t("serverOverviewDetails.connectionSummary")} value={serverConnectionSummary(server, t)} />
						{server.managementMode === "AGENT" ? (
							<>
								<InfoRow label={t("serversPage.agent.version")} value={server.agent?.version ?? "—"} />
								<InfoRow
									label={t("serversPage.agent.lastSeen")}
									value={server.agent?.lastSeenAt ? formatDateTime(new Date(server.agent.lastSeenAt), locale) : t("serversPage.agent.never")}
								/>
							</>
						) : null}
						{(["metrics", "command", "storage", ...(server.managementMode === "AGENT" ? ["fileRead", "fileWrite"] as const : [])] as const).map((key) => {
							const observation = server.capabilities?.[key];
							return <InfoRow key={key} label={t(`serverOverviewDetails.success.${key}`)} value={observation ? `${observation.channel} · ${formatDateTime(new Date(observation.at), locale)}` : t("serverOverviewDetails.noEvidence")} />;
						})}
						{server.managementMode === "AGENT" && server.agent?.lastError ? <InfoRow label={t("serversPage.management.lastError")} value={server.agent.lastError} /> : null}
						{server.enabled && server.managementMode === "AGENT" && canEditProfile && server.hasSshCredential !== false ? (
							<ServerAgentReinstall serverId={server.id} version={server.agent?.version ?? null} />
						) : null}
						{server.operatingSystem !== "WINDOWS" ? (
							<OsDialectSection serverId={server.id} osDialect={server.osDialect} osInfo={server.osInfo} />
						) : null}
					</div>
					<div className="grid gap-2 sm:grid-cols-2">
						{diagnosticItems.map((item) => (
							<div key={item.label} data-inset className="p-3">
								<div className="flex items-center justify-between gap-2">
									<span className="text-xs font-medium text-[var(--text-primary)]">{item.label}</span>
									<StatusBadge tone={item.tone}>{item.status}</StatusBadge>
								</div>
								<div className="mt-2 text-xs leading-5 text-[var(--text-muted)]">{item.detail}</div>
								{item.href ? (
									<Link href={item.href} className="mt-2 inline-flex text-xs font-medium text-[var(--text-secondary)] underline-offset-4 hover:underline">
										{t("serverOverviewDetails.openRelatedEntry")}
									</Link>
								) : null}
							</div>
						))}
					</div>
					<ServerLatestCommands commands={server.latestCommands} />
				</div>
			</Disclosure>
		</div>
	);
}
