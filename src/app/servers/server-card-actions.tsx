"use client";

import { useEffect, useImperativeHandle, useRef, useState } from "react";

import { SubmitButton } from "@/components/submit-button";
import { useI18n } from "@/lib/i18n/use-locale";

import { useDetailsUnsavedGuard } from "./server-details-unsaved";
import { useProfileChanges } from "./use-profile-changes";
import { useServerForm, type ServerActionState } from "./use-server-form";
import { ServerCardTransferForm, type TransferFormHandle } from "./server-card-transfer-form";
import { ServerCardDeleteForm } from "./server-card-delete-form";
import { ServerCardEditForm } from "./server-card-edit-form";
import { HostKeyComparison, ServerHostKeyReverify } from "./server-host-key-reverify";
import type { ServerOverviewDetailsServer } from "./server-overview-details";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { RowActions } from "@/components/row-actions-menu";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { ServerConnectionAction } from "./server-connection-action";
import { ServerTerminalButton } from "./server-terminal-button";
import { serverServicesHref } from "@/lib/ui/deep-links";

/** The hub's own host is reached without SSH: it has no host key to pin. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

type ServerCardActionsProps = {
  server: ServerOverviewDetailsServer;
  canManageServers: boolean;
  canUseSshTerminal: boolean;
  /** Where "Run a command" on this server leads; absent when the viewer may not start commands. */
  commandHref?: string;
  onSshConnect?: () => void;
  closeGuard?: React.Ref<(close: () => void) => void>;
};

function useProfileEditor(editState: ServerActionState) {
  const [showEdit, setShowEdit] = useState(false);
  const [dirty, setDirty] = useState(false);
  const { requestAction, confirmLocalDiscard, discardDialog } = useDetailsUnsavedGuard(dirty);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a successful save establishes a clean profile
    if (editState.success) setDirty(false);
  }, [editState]);
  const requestDiscard = () => confirmLocalDiscard(dirty, () => {
    setDirty(false);
    setShowEdit(false);
  });
  return { showEdit, setShowEdit, setDirty, requestAction, requestDiscard, discardDialog };
}

/** What one does with the server from its details: open it, run a command on it, change it (behind "⋯"). */
export function ServerCardActions({ server, canManageServers, canUseSshTerminal, commandHref, onSshConnect, closeGuard }: ServerCardActionsProps) {
  const { id: serverId, name: serverName, host, enabled } = server;
  const windows = server.operatingSystem === "WINDOWS";
  const hasTerminal = windows ? server.windowsSshAvailable ?? Boolean(server.storageNode) : server.hasSshCredential !== false;
  const { t } = useI18n();
  const [editState, editAction] = useServerForm("update");
  const { showEdit, setShowEdit, setDirty, requestDiscard, requestAction, discardDialog } = useProfileEditor(editState);
  useImperativeHandle(closeGuard, () => requestAction, [requestAction]);
  const canEditProfile = canManageServers && !server.profileLocked;
  const transferForm = useRef<TransferFormHandle>(null);
  const changes = useProfileChanges({ serverId, editing: showEdit, openEditor: () => setShowEdit(true), requestDiscard });
  const { section, toggleState } = changes;

  const requestConnect = (open: () => void) => requestAction(() => {
    onSshConnect?.();
    open();
  });

  return (
    <div className="space-y-3">
      {/* One row: open the server, run a command on it, and the profile's own changes behind "⋯" (dangerous last). */}
      <div className="flex flex-wrap items-center gap-2">
        {enabled && canUseSshTerminal && windows ? (
          <ServerConnectionAction protocol="rdp" requestConnect={requestConnect} serverId={serverId} serverName={serverName} host={host} size="sm" block={false} />
        ) : null}
        {enabled && canUseSshTerminal && hasTerminal ? <ServerTerminalButton server={server} requestConnect={requestConnect} /> : null}
        {commandHref && enabled ? (
          <ButtonLink size="sm" variant="secondary" href={commandHref}>{t("serverCardActions.runCommand")}</ButtonLink>
        ) : null}
        {enabled ? (
          <ButtonLink size="sm" variant="secondary" href={serverServicesHref(serverId)}>{t("serverOverviewDetails.link.services")}</ButtonLink>
        ) : null}
        <RowActions
          name={serverName}
          className="ml-auto"
          items={[
            canEditProfile && { label: t("serverCardActions.edit.toggleShow"), onSelect: () => changes.choose("edit") },
            canEditProfile && !LOCAL_HOSTS.has(host.toLowerCase()) && (!windows || Boolean(server.storageNode))
              && { label: t("serversPage.hostKey.reverify"), onSelect: () => changes.choose("hostKey") },
            server.canTransfer && { label: t("serverCardActions.transfer.open"), onSelect: () => { changes.close(); transferForm.current?.open(); } },
            canEditProfile && (enabled
              ? { label: t("serverCardActions.toggle.disable"), onSelect: changes.askToDisable, danger: true }
              : { label: t("serverCardActions.toggle.enable"), onSelect: changes.enable }),
            canEditProfile && { label: t("serverCardActions.delete.confirm"), onSelect: changes.askToDelete, danger: true },
          ]}
        />
      </div>

      {canManageServers && server.profileLocked ? (
        <p className="text-xs leading-5 text-[var(--text-muted)]">{t("serverCardActions.platformManaged")}</p>
      ) : null}

      {canEditProfile && showEdit ? (
        <ServerCardEditForm server={server} onDirty={() => setDirty(true)} editAction={editAction} editState={editState} />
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
      {server.canTransfer ? (
        <ServerCardTransferForm ref={transferForm} serverId={serverId} serverName={serverName} currentTeamId={server.teamId ?? null} />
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
