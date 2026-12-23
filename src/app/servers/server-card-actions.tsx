"use client";

import { useEffect, useImperativeHandle, useRef, useState } from "react";

import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { SubmitButton } from "@/components/submit-button";
import { useI18n } from "@/lib/i18n/use-locale";

import { useProfileChanges } from "./use-profile-changes";
import { useServerForm, type ServerActionState } from "./use-server-form";
import { ServerCardDirectGatewayForm, type ServerCardDirectGateway } from "./server-card-actions-direct-gateway";
import { ServerCardTransferForm, type TransferFormHandle } from "./server-card-transfer-form";
import { ServerCardDeleteForm } from "./server-card-delete-form";
import { ServerCardEditForm } from "./server-card-edit-form";
import { HostKeyComparison, ServerHostKeyReverify } from "./server-host-key-reverify";
import { useSshTerminal } from "./ssh-terminal-context";
import { ActionButton, ButtonLink, type ButtonSize } from "@/components/action-button";
import { RowActions } from "@/components/row-actions-menu";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InlineLoading, Notice } from "@/components/ui-primitives";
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
	/** Where "Run a command" on this server leads; absent when the viewer may not start commands. */
	commandHref?: string;
	/** The services page of the server; like `commandHref` given by the details, not by the card in the list. */
	servicesHref?: string;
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
	commandHref,
	servicesHref,
}: ServerCardActionsProps) {
	const { t } = useI18n();
	const [editState, editAction] = useServerForm("update");
	const { showEdit, setShowEdit, setDirty, requestDiscard, requestAction, discardDialog } = useProfileEditor(editState);
	useImperativeHandle(closeGuard, () => requestAction, [requestAction]);
	const terminal = useSshTerminal();
	// Another shell on the same server, once one is open (the terminal button focuses the open tab).
	const terminalOpen = terminal.hasTerminal?.(serverId) ?? false;
	const canEditProfile = canManageServers && !profileLocked;
	const transferForm = useRef<TransferFormHandle>(null);
	const changes = useProfileChanges({ serverId, editing: showEdit, openEditor: () => setShowEdit(true), requestDiscard });
	const { section, toggleState } = changes;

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
			{/* One row: open the server, run a command on it, and the profile's own changes behind "⋯" (dangerous last). */}
			<div className="flex flex-wrap items-center gap-2">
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
				{commandHref && enabled ? (
					<ButtonLink size={terminalSize} variant="secondary" href={commandHref}>{t("serverCardActions.runCommand")}</ButtonLink>
				) : null}
				{servicesHref && enabled ? (
					<ButtonLink size={terminalSize} variant="secondary" href={servicesHref}>{t("serverOverviewDetails.link.services")}</ButtonLink>
				) : null}
				<RowActions
					name={serverName}
					className="ml-auto"
					items={[
						canEditProfile && { label: t("serverCardActions.edit.toggleShow"), onSelect: () => changes.choose("edit") },
						canEditProfile && !LOCAL_HOSTS.has(host.toLowerCase()) && (operatingSystem !== "WINDOWS" || Boolean(storageNodeId))
							&& { label: t("serversPage.hostKey.reverify"), onSelect: () => changes.choose("hostKey") },
						canTransfer && { label: t("serverCardActions.transfer.open"), onSelect: () => { changes.close(); transferForm.current?.open(); } },
						canEditProfile && (enabled
							? { label: t("serverCardActions.toggle.disable"), onSelect: changes.askToDisable, danger: true }
							: { label: t("serverCardActions.toggle.enable"), onSelect: changes.enable }),
						canEditProfile && { label: t("serverCardActions.delete.confirm"), onSelect: changes.askToDelete, danger: true },
					]}
				/>
			</div>

			{/* A details view that folds the direct protocols away renders this form itself and passes no gateway. */}
			{canEditProfile && directGateway && (operatingSystem !== "WINDOWS" || storageNodeId) ? (
				<ServerCardDirectGatewayForm serverId={serverId} directGateway={directGateway} operatingSystem={operatingSystem} />
			) : null}

			{canManageServers && profileLocked ? (
				<p className="text-xs leading-5 text-[var(--text-muted)]">{t("serverCardActions.platformManaged")}</p>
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
			{canEditProfile && showEdit ? (
				<ActionButton variant="secondary" className="w-full" onClick={requestDiscard}>{t("serverCardActions.edit.toggleHide")}</ActionButton>
			) : null}

			{canEditProfile && (section === "toggle" || toggleState.hostKeySha256) ? (
				changes.working ? <InlineLoading label={t("serverCardActions.toggle.enabling")} />
					: !enabled && toggleState.hostKeySha256 ? <EnableHostKeyForm serverId={serverId} state={toggleState} action={changes.toggleAction} onCancel={changes.close} />
						: toggleState.error ? <Notice tone="danger" compact>{toggleState.error}</Notice>
							: toggleState.success ? <Notice tone="success" compact>{toggleState.success}</Notice> : null
			) : null}
			<ConfirmDialog
				open={changes.confirmingDisable}
				title={t("serverCardActions.toggle.disableTitle", { name: serverName })}
				description={t("serverCardActions.toggle.disableDesc")}
				cancelLabel={t("common.cancel")}
				confirmLabel={t("serverCardActions.toggle.disable")}
				onCancel={changes.close}
				onConfirm={changes.disable}
			/>

			{/* A reinstalled VPS presents a new host key: this is the way to trust it again. */}
			{canEditProfile && section === "hostKey" ? <ServerHostKeyReverify serverId={serverId} /> : null}

			{discardDialog}
			{canTransfer ? (
				<ServerCardTransferForm ref={transferForm} serverId={serverId} serverName={serverName} currentTeamId={teamId} />
			) : null}

			{canEditProfile && section === "delete" ? (
				<ServerCardDeleteForm
					serverId={serverId}
					serverName={serverName}
					looking={changes.working}
					deleteAction={changes.deleteAction}
					deleteState={changes.deleteState}
					onCancel={changes.close}
				/>
			) : null}
		</div>
	);
}

/** Enabling met a host key nobody confirmed yet, or another one than before: it is compared and accepted first. */
function EnableHostKeyForm({ serverId, state, action, onCancel }: {
	serverId: string;
	state: ServerActionState;
	action: (formData: FormData) => void;
	onCancel: () => void;
}) {
	const { t } = useI18n();
	const changed = Boolean(state.previousHostKeySha256);
	return (
		<form action={action} className="space-y-2">
			<input type="hidden" name="enabled" value="true" />
			<input type="hidden" name="serverId" value={serverId} />
			<input type="hidden" name="approvedHostKeySha256" value={state.hostKeySha256} />
			<Notice tone="warning" role="group" compact>
				<p className="font-medium text-[var(--text-primary)]">{t(changed ? "serversPage.hostKey.changedTitle" : "serverCardActions.toggle.hostKeyTitle")}</p>
				<p className="mb-2">{t(changed ? "serversPage.hostKey.changedDesc" : "serverCardActions.toggle.hostKeyDesc")}</p>
				<HostKeyComparison previous={state.previousHostKeySha256} current={state.hostKeySha256!} />
				<label className="flex items-start gap-2 text-[var(--text-primary)]">
					<input type="checkbox" required className="mt-0.5 h-4 w-4 accent-[var(--accent)]" />
					<span>{t("serverCardActions.toggle.hostKeyConfirm")}</span>
				</label>
			</Notice>
			<div className="flex gap-2">
				<SubmitButton pendingLabel={t("serverCardActions.toggle.enabling")} variant="primary" className="flex-1">{t("serverCardActions.toggle.confirmAndEnable")}</SubmitButton>
				<ActionButton variant="secondary" className="flex-1" onClick={onCancel}>{t("common.cancel")}</ActionButton>
			</div>
		</form>
	);
}
