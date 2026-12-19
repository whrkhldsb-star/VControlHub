"use client";

import { useEffect, useImperativeHandle, useState } from "react";

import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { SubmitButton } from "@/components/submit-button";
import { useI18n } from "@/lib/i18n/use-locale";

import { useServerForm, type ServerActionState } from "./use-server-form";
import { ServerCardDirectGatewayForm, type ServerCardDirectGateway } from "./server-card-actions-direct-gateway";
import { ServerCardTransferForm } from "./server-card-transfer-form";
import { ServerCardDeleteForm } from "./server-card-delete-form";
import { ServerCardEditForm } from "./server-card-edit-form";
import { HostKeyComparison, ServerHostKeyReverify } from "./server-host-key-reverify";
import { useSshTerminal } from "./ssh-terminal-context";
import { ActionButton, type ButtonSize } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { ServerConnectionAction } from "./server-connection-action";
import type { ServerBillingDto } from "@/lib/server/billing-form";
import type { ServerSyncTargetAuth } from "@/lib/sync/target-auth";

/** The hub's own host is reached without SSH: it has no host key to pin. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

type ServerCardActionsProps = {
	terminalSize?: ButtonSize;
	terminalBlock?: boolean;
	operatingSystem?: string;
	rdpDomain?: string;
	rdpIgnoreCertificate?: boolean;
	rdpCertificateSha256?: string;
	serverId: string;
	serverName: string;
	host: string;
	port: number;
	enabled: boolean;
	username?: string;
	connectionType?: "SSH_KEY" | "PASSWORD";
	sshKeyId?: string | null;
	managementMode?: "DIRECT" | "AGENT";
	hasSshCredential?: boolean;
	description?: string | null;
	tags?: string[] | null;
	/** Admin-only approval-policy selector tags. */
	policyTags?: string[] | null;
	/** Platform administrators may edit `policyTags` (hidden from everyone else). */
	canEditPolicyTags?: boolean;
	costAutoSync?: boolean;
	costMonthlyAmount?: string | null;
	costCurrency?: "CNY" | "USD" | "EUR" | "JPY" | "HKD";
	costProvider?: string | null;
	costLastSyncedAt?: string | null;
	billing?: ServerBillingDto | null;
	storagePath?: string | null;
	storageNodeId?: string | null;
	windowsSshAvailable?: boolean;
	syncTargetAuth?: ServerSyncTargetAuth;
	windowsSftpPort?: number;
	windowsSftpUsername?: string;
	canManageServers?: boolean;
	/** Platform-assigned server viewed by a customer account: profile is read-only. */
	profileLocked?: boolean;
	/** Platform administrators may move the server to another customer. */
	canTransfer?: boolean;
	teamId?: string | null;
	canUseSshTerminal?: boolean;
	onSshConnect?: () => void;
	closeGuard?: React.Ref<(close: () => void) => void>;
	directGateway?: ServerCardDirectGateway;
};

function useProfileEditor(editState: ServerActionState) {
	const [showEdit, setShowEdit] = useState(false);
	const [dirty, setDirty] = useState(false);
	const guard = useUnsavedChangesGuard({ dirty, onDiscard: () => { setDirty(false); setShowEdit(false); } });
	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect -- a successful save establishes a clean profile
		if (editState.success) setDirty(false);
	}, [editState]);
	return { showEdit, setShowEdit, setDirty, ...guard };
}

export function ServerCardActions({
	terminalSize = "md", terminalBlock = true,
	operatingSystem = "LINUX", rdpDomain, rdpIgnoreCertificate, rdpCertificateSha256,
	serverId,
	serverName,
	host,
	port,
	enabled,
	username = "root",
	connectionType = "PASSWORD",
	sshKeyId = null,
	managementMode = "DIRECT",
	hasSshCredential = true,
	description = "",
	tags = [],
	policyTags = [],
	canEditPolicyTags = false,
	costAutoSync = false,
	costMonthlyAmount = null,
	costCurrency = "CNY",
	costProvider = null,
	costLastSyncedAt = null,
	billing = null,
	storagePath = null,
	storageNodeId = null,
	windowsSshAvailable = Boolean(storageNodeId),
	syncTargetAuth = "inherit",
	windowsSftpPort,
	windowsSftpUsername = "",
	canManageServers = true,
	profileLocked = false,
	canTransfer = false,
	teamId = null,
	canUseSshTerminal = false,
	onSshConnect,
	closeGuard,
	directGateway,
}: ServerCardActionsProps) {
	const { t } = useI18n();
	const [toggleState, toggleAction] = useServerForm("toggle");
	const [deleteState, deleteAction] = useServerForm("delete");
	const [editState, editAction] = useServerForm("update");
	const { showEdit, setShowEdit, setDirty, requestDiscard, requestAction, discardDialog } = useProfileEditor(editState);
	useImperativeHandle(closeGuard, () => requestAction, [requestAction]);
	const terminal = useSshTerminal();
	// Another shell on the same server, once one is open (the terminal button focuses the open tab).
	const terminalOpen = terminal.hasTerminal?.(serverId) ?? false;
	const canEditProfile = canManageServers && !profileLocked;

	const requestConnect = (open: () => void) => requestAction(() => {
		onSshConnect?.();
		open();
	});
	const handleOpenTerminal = (newSession = false) => requestConnect(() => {
		const sshPort = operatingSystem === "WINDOWS" ? windowsSftpPort : port;
		terminal.openTerminal({
			serverId, serverName,
			host: sshPort ? `${host}:${sshPort}` : host,
			operatingSystem: operatingSystem === "WINDOWS" ? "WINDOWS" : "LINUX",
		}, { newSession });
	});

	return (
		<div className="space-y-3">
			{enabled && canUseSshTerminal && operatingSystem === "WINDOWS" && (
				<ServerConnectionAction protocol="rdp" requestConnect={requestConnect}
					serverId={serverId} serverName={serverName} host={host} size={terminalSize} block={terminalBlock} />
			)}
			{/* Windows terminals use the cloud-storage OpenSSH binding. */}
			{enabled && canUseSshTerminal && (operatingSystem !== "WINDOWS" || windowsSshAvailable) ? (
				<>
					<ServerConnectionAction protocol="ssh" serverId={serverId} serverName={serverName}
						size={terminalSize} block={terminalBlock} onClick={() => handleOpenTerminal()} />
					{terminalOpen ? (
						<ActionButton variant="ghost" size="sm" block={terminalBlock}
							aria-label={t("serverCardActions.sshNewSessionAria", { name: serverName })}
							data-server-connection="ssh-new-session"
							onClick={() => handleOpenTerminal(true)}>
							{t("serverCardActions.sshNewSession")}
						</ActionButton>
					) : null}
				</>
			) : null}

			{canEditProfile && directGateway && (operatingSystem !== "WINDOWS" || storageNodeId) ? (
				<ServerCardDirectGatewayForm serverId={serverId} directGateway={directGateway} operatingSystem={operatingSystem} />
			) : null}

			{canManageServers && profileLocked ? (
				<p className="text-xs leading-5 text-[var(--text-muted)]">{t("serverCardActions.platformManaged")}</p>
			) : null}

			{canEditProfile ? (
				<ActionButton variant="secondary"
					onClick={() => showEdit ? requestDiscard() : setShowEdit(true)}

					className="w-full"
				>
					{showEdit
						? t("serverCardActions.edit.toggleHide")
						: t("serverCardActions.edit.toggleShow")}
				</ActionButton>
			) : null}

			{canEditProfile && showEdit ? (
				<ServerCardEditForm
					teamId={teamId}
					onDirty={() => setDirty(true)}
					operatingSystem={operatingSystem} rdpDomain={rdpDomain} rdpIgnoreCertificate={rdpIgnoreCertificate} rdpCertificateSha256={rdpCertificateSha256}
					serverId={serverId}
					serverName={serverName}
					host={host}
					port={port}
					username={username}
					connectionType={connectionType}
					sshKeyId={sshKeyId}
					managementMode={managementMode}
					hasSshCredential={hasSshCredential}
					description={description}
					tags={tags}
					policyTags={policyTags}
					canEditPolicyTags={canEditPolicyTags}
					costAutoSync={costAutoSync}
					costMonthlyAmount={costMonthlyAmount}
					costCurrency={costCurrency}
					costProvider={costProvider}
					costLastSyncedAt={costLastSyncedAt}
					billing={billing}
					storagePath={storagePath}
					storageNodeId={storageNodeId}
					syncTargetAuth={syncTargetAuth}
					windowsSftpPort={windowsSftpPort}
					windowsSftpUsername={windowsSftpUsername}
					editAction={editAction}
					editState={editState}
				/>
			) : null}

				{canEditProfile ? (
					<form action={toggleAction} className="space-y-2">
						<input type="hidden" name="enabled" value={String(!enabled)} />
						<input type="hidden" name="serverId" value={serverId} />
						{!enabled && toggleState.hostKeySha256 ? (
							<Notice tone="warning" role="group" compact>
								<p className="font-medium text-[var(--text-primary)]">{t(toggleState.previousHostKeySha256 ? "serversPage.hostKey.changedTitle" : "serverCardActions.toggle.hostKeyTitle")}</p>
								<p className="mb-2">{t(toggleState.previousHostKeySha256 ? "serversPage.hostKey.changedDesc" : "serverCardActions.toggle.hostKeyDesc")}</p>
								<HostKeyComparison previous={toggleState.previousHostKeySha256} current={toggleState.hostKeySha256} />
								<input type="hidden" name="approvedHostKeySha256" value={toggleState.hostKeySha256} />
								<label className="flex items-start gap-2 text-[var(--text-primary)]">
									<input type="checkbox" required className="mt-0.5 h-4 w-4 accent-[var(--accent)]" />
									<span>{t("serverCardActions.toggle.hostKeyConfirm")}</span>
								</label>
							</Notice>
						) : null}
						<SubmitButton
						pendingLabel={t("serverCardActions.toggle.pending")}
						variant="ghost"
						className="w-full"
					>
							{!enabled && toggleState.hostKeySha256
								? t("serverCardActions.toggle.confirmAndEnable")
								: enabled
								? t("serverCardActions.toggle.disable")
								: t("serverCardActions.toggle.enable")}
					</SubmitButton>
						{toggleState.error && !toggleState.hostKeySha256 ? (
						<Notice tone="danger" compact>
							{toggleState.error}
						</Notice>
					) : null}
					{toggleState.success ? (
						<Notice tone="success" compact>
							{toggleState.success}
						</Notice>
					) : null}
				</form>
			) : null}

			{/* A reinstalled VPS presents a new host key: this is the way to trust it again. */}
			{canEditProfile && !LOCAL_HOSTS.has(host.toLowerCase()) && (operatingSystem !== "WINDOWS" || Boolean(storageNodeId)) ? (
				<ServerHostKeyReverify serverId={serverId} />
			) : null}

			{discardDialog}
			{canTransfer ? (
				<ServerCardTransferForm serverId={serverId} serverName={serverName} currentTeamId={teamId} />
			) : null}

			{canEditProfile ? (
				<ServerCardDeleteForm
					serverId={serverId}
					serverName={serverName}
					deleteAction={deleteAction}
					deleteState={deleteState}
				/>
			) : null}
		</div>
	);
}
