"use client";

import { useEffect, useState } from "react";
import { SubmitButton } from "@/components/submit-button";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServerActionState } from "./use-server-form";

import { UI_INPUT } from "@/lib/ui/classes";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { ServerManagementModeFields } from "./server-management-mode-fields";
import { RdpCredentialFields } from "./rdp-credential-fields";
import { WindowsSftpFields } from "./windows-sftp-fields";
import { Notice, SegmentedControl } from "@/components/ui-primitives";
import { useSshKeyOptions } from "./ssh-key-options";
import { ServerCostFields } from "./server-cost-fields";
import { ServerSyncTargetAuthField } from "./server-sync-target-auth-field";
import { HostKeyComparison } from "./server-host-key-reverify";
import type { ServerOverviewDetailsServer } from "./server-overview-details";

type Props = {
  server: ServerOverviewDetailsServer;
  onDirty?: () => void;
  editAction: (formData: FormData) => void | Promise<void>;
  editState: ServerActionState;
};

function useServerEditForm({ server, editState, onDirty }: Props) {
  const { id: serverId, username, rdpDomain, connectionType, managementMode, sshKeyId, storageNode } = server;
  const hasSshCredential = server.hasSshCredential !== false;
  const { t } = useI18n();
  const windows = server.operatingSystem === "WINDOWS";
  const [observedHostKeySha256, setObservedHostKeySha256] = useState(
    () => editState.hostKeySha256 ?? "",
  );
  const [hostKeyConfirmed, setHostKeyConfirmed] = useState(false);
  // Only while the prompt shows the fingerprint this answer reported: editing the endpoint clears both.
  const previousHostKeySha256 = observedHostKeySha256 && observedHostKeySha256 === editState.hostKeySha256
    ? editState.previousHostKeySha256 ?? null
    : null;
  const [selectedManagementMode, setSelectedManagementMode] = useState(managementMode);
  const [selectedConnectionType, setSelectedConnectionType] = useState(connectionType);
  // Windows: another account needs its own password — the stored one belongs
  // to the account the node used before.
  const [rdpAccountChanged, setRdpAccountChanged] = useState(false);
  const availableKeys = useSshKeyOptions();
  const sshKeys = server.teamId === undefined ? availableKeys : availableKeys.filter(key => key.teamId === server.teamId);
  // Switching the login type keeps nothing of the old credential (also under
  // Agent mode, where saving without one would drop it): the new one is required.
  const switchingMode = selectedManagementMode !== managementMode;
  const credentialRequired = switchingMode || selectedConnectionType !== connectionType || (selectedManagementMode === "DIRECT" && !hasSshCredential);
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(
    editState,
    Boolean(editState.error),
  );
  useEffect(() => {
    if (editState.hostKeySha256) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the probe's answer fills the field
      setObservedHostKeySha256(editState.hostKeySha256);
      setHostKeyConfirmed(false);
    } else if (editState.error || editState.success) {
      setObservedHostKeySha256("");
      setHostKeyConfirmed(false);
    }
  }, [editState.error, editState.hostKeySha256, editState.success]);

  return {
    serverId, username, rdpDomain, connectionType, sshKeyId, storageNode, hasSshCredential, t,
    windows, observedHostKeySha256, setObservedHostKeySha256, hostKeyConfirmed, setHostKeyConfirmed,
    previousHostKeySha256, selectedManagementMode, setSelectedManagementMode,
    selectedConnectionType, setSelectedConnectionType, rdpAccountChanged, setRdpAccountChanged,
    sshKeys, switchingMode, credentialRequired, formRef, captureBeforeSubmit, server, onDirty,
  };
}

function EditConnectionFields({ form }: { form: ReturnType<typeof useServerEditForm> }) {
  const {
    serverId, rdpDomain, connectionType, sshKeyId, storageNode, t, windows, observedHostKeySha256,
    setObservedHostKeySha256, hostKeyConfirmed, setHostKeyConfirmed, previousHostKeySha256,
    selectedManagementMode, selectedConnectionType, setSelectedConnectionType, rdpAccountChanged,
    sshKeys, switchingMode, credentialRequired, server, onDirty,
  } = form;
  return (
    <>
      {windows ? <><RdpCredentialFields idPrefix={`edit-rdp-${serverId}`} editing passwordRequired={rdpAccountChanged || (switchingMode && selectedManagementMode === "DIRECT")} certificateSha256={server.rdpCertificateSha256} domain={rdpDomain} ignoreCertificate={server.rdpIgnoreCertificate} />
      <WindowsSftpFields editing configured={Boolean(storageNode?.username && storageNode.basePath)} port={storageNode?.port ?? 22} username={storageNode?.username ?? ""} basePath={storageNode?.basePath || "/C:/VControlHub/Files"} />
      {observedHostKeySha256 ? <Notice tone="warning" role="group" compact>
        <p className="font-medium text-[var(--text-primary)]">{t(previousHostKeySha256 ? "serversPage.hostKey.changedTitle" : "serverCardActions.edit.hostKeyTrustTitle")}</p>
        {previousHostKeySha256 ? <p className="mb-2">{t("serversPage.hostKey.changedDesc")}</p> : null}
        <HostKeyComparison previous={previousHostKeySha256} current={observedHostKeySha256} />
        <input type="hidden" name="approvedHostKeySha256" value={observedHostKeySha256} />
        <label className="mt-2 flex items-start gap-2"><input type="checkbox" required checked={hostKeyConfirmed} onChange={(event) => setHostKeyConfirmed(event.currentTarget.checked)} />{t("serverCardActions.edit.hostKeyConfirm")}</label>
      </Notice> : null}</> : <>
      <Notice tone="warning" role="group" compact>
        <span className="block font-medium text-[var(--text-primary)]">
          {t("serverCardActions.edit.hostKeyTrustTitle")}
        </span>
        <span className="block text-xs text-[var(--text-muted)]">
          {t("serverCardActions.edit.hostKeyTrustDesc")}
        </span>
        {observedHostKeySha256 ? (
          <>
            {previousHostKeySha256 ? <span className="block font-medium text-[var(--text-primary)]">{t("serversPage.hostKey.changedDesc")}</span> : null}
            <HostKeyComparison previous={previousHostKeySha256} current={observedHostKeySha256} />
            <input type="hidden" name="approvedHostKeySha256" value={observedHostKeySha256} />
            <label className="flex items-start gap-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                required
                checked={hostKeyConfirmed}
                onChange={(event) => setHostKeyConfirmed(event.currentTarget.checked)}
                className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
              />
              <span>{t("serverCardActions.edit.hostKeyConfirm")}</span>
            </label>
          </>
        ) : null}
      </Notice>
      <div className="space-y-1.5">
        <span className="ui-label block">{t("serversPage.create.connectionType")}</span>
        <SegmentedControl
          block
          ariaLabel={t("serversPage.create.connectionType")}
          value={selectedConnectionType}
          onChange={(value) => {
            onDirty?.();
            setSelectedConnectionType(value);
            setObservedHostKeySha256("");
            setHostKeyConfirmed(false);
          }}
          options={[
            { value: "SSH_KEY", label: t("serversPage.create.sshKey") },
            { value: "PASSWORD", label: t("serversPage.create.password") },
          ]}
        />
      </div>
      {selectedConnectionType === "SSH_KEY" ? (
        <>
          <label className="ui-label block" htmlFor={`edit-ssh-key-${serverId}`}>
            {t("serversPage.create.sshKey")}
          </label>
          <select
            id={`edit-ssh-key-${serverId}`}
            name="sshKeyId"
            key={selectedManagementMode}
            defaultValue={!switchingMode && connectionType === "SSH_KEY" ? sshKeyId ?? "" : ""}
            required={credentialRequired || selectedManagementMode === "DIRECT"}
            className={UI_INPUT}
          >
            <option value="">{t("serversPage.create.selectKey")}</option>
            {sshKeys.map((key) => (
              <option key={key.id} value={key.id}>{key.name} · {key.fingerprint}</option>
            ))}
            {/* A key outside this account's library (e.g. another customer's) stays selectable as is. */}
            {connectionType === "SSH_KEY" && sshKeyId && !sshKeys.some((key) => key.id === sshKeyId) ? (
              <option value={sshKeyId}>{t("serverCardActions.edit.currentKey")}</option>
            ) : null}
          </select>
          <p className="text-xs text-[var(--text-muted)]">{t("serverCardActions.edit.sshKeyHint")}</p>
        </>
      ) : (
        <>
          <label className="ui-label block" htmlFor={`edit-password-${serverId}`}>
            {t(credentialRequired ? "serversPage.create.password" : "serverCardActions.edit.password")}
          </label>
          <input
            key={credentialRequired ? "password-required" : "password-optional"}
            id={`edit-password-${serverId}`}
            name="password"
            type="password"
            defaultValue=""
            autoComplete="new-password"
            required={credentialRequired}
            className={UI_INPUT}
          />
        </>
      )}
      </>}
    </>
  );
}

export function ServerCardEditForm(props: Props) {
  const { editAction, editState } = props;
  const form = useServerEditForm(props);
  const {
    serverId, username, rdpDomain, connectionType, sshKeyId, storageNode, hasSshCredential, t,
    windows, observedHostKeySha256, setObservedHostKeySha256, setHostKeyConfirmed,
    selectedManagementMode, setSelectedManagementMode, selectedConnectionType, setRdpAccountChanged,
    switchingMode, formRef, captureBeforeSubmit, server, onDirty,
  } = form;

  return (
    <form
      // After a saved change React puts every field back to its first value, and a mounted <select> does not follow a
      // new default: what was saved last would be sent back by the next save. The form starts anew with it instead.
      key={JSON.stringify([sshKeyId, server.costCurrency, server.syncTargetAuth, server.billing])}
      ref={formRef}
      action={editAction}
      onSubmit={captureBeforeSubmit}
      aria-label={t("serverCardActions.edit.formAria")}
      data-tile className="space-y-3 p-3"
      onChange={(event) => {
        onDirty?.();
        const field = event.target;
        if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement)) return;
        if (windows && (field.name === "username" || field.name === "rdpDomain")) {
          const value = (name: string) => ((field.form?.elements.namedItem(name) as HTMLInputElement | null)?.value ?? "").trim();
          setRdpAccountChanged(value("username").toLowerCase() !== username.trim().toLowerCase() || value("rdpDomain").toLowerCase() !== (rdpDomain ?? "").trim().toLowerCase());
        }
        if (["host", "port", "username", "password", "sshKeyId", "windowsSftpPort", "windowsSftpUsername", "windowsSftpPassword"].includes(field.name)) {
          setObservedHostKeySha256("");
          setHostKeyConfirmed(false);
        }
      }}
    >
      <input type="hidden" name="serverId" value={serverId} />
      <input type="hidden" name="operatingSystem" value={windows ? "WINDOWS" : "LINUX"} />
      <p className="text-xs text-[var(--text-muted)]">{t("serversPage.windows.os")}{t("common.colon")}{windows ? "Windows" : "Linux"}</p>
      <input type="hidden" name="connectionType" value={windows ? connectionType : selectedConnectionType} />
      <ServerManagementModeFields
        selectedValue={selectedManagementMode}
        onChange={(mode) => {
          onDirty?.();
          setSelectedManagementMode(mode);
          setObservedHostKeySha256("");
          setHostKeyConfirmed(false);
        }}
        platform={windows ? "WINDOWS" : "LINUX"}
      />
      {switchingMode ? <Notice compact>{t(windows ? "serversPage.management.switchWindows" : "serversPage.management.switchLinux")}</Notice> : null}
      {!windows && !switchingMode && selectedManagementMode === "AGENT" && hasSshCredential ? (
        <label data-inset="" className="flex items-start gap-2 border-[var(--warning-border)] p-3 text-xs text-[var(--text-secondary)]">
          <input name="removeSshCredential" type="checkbox" className="mt-0.5 h-4 w-4" />
          <span><span className="block font-medium text-[var(--text-primary)]">{t("serversPage.management.removeCredential")}</span><span className="mt-1 block text-[var(--text-muted)]">{t("serversPage.management.removeCredentialHint")}</span></span>
        </label>
      ) : null}
      <label className="ui-label block" htmlFor={`edit-name-${serverId}`}>
        {t("serverCardActions.edit.name")}
      </label>
      <input
        id={`edit-name-${serverId}`}
        name="name"
        type="text"
        defaultValue={server.name}
        className={UI_INPUT}
      />
      <label className="ui-label block" htmlFor={`edit-host-${serverId}`}>
        {t("serverCardActions.edit.host")}
      </label>
      <input
        id={`edit-host-${serverId}`}
        name="host"
        type="text"
        defaultValue={server.host}
        className={UI_INPUT}
      />
      <label className="ui-label block" htmlFor={`edit-port-${serverId}`}>
        {t(windows ? "serversPage.windows.port" : "serverCardActions.edit.port")}
      </label>
      <input
        id={`edit-port-${serverId}`}
        name="port"
        type="number"
        min={1}
        max={65535}
        defaultValue={server.port}
        className={UI_INPUT}
      />
      <label className="ui-label block" htmlFor={`edit-username-${serverId}`}>
        {t(windows ? "serversPage.windows.username" : "serverCardActions.edit.username")}
      </label>
      <input
        id={`edit-username-${serverId}`}
        name="username"
        type="text"
        defaultValue={username}
        className={UI_INPUT}
      />
      <EditConnectionFields form={form} />
      <label className="ui-label block" htmlFor={`edit-description-${serverId}`}>
        {t("serverCardActions.edit.description")}
      </label>
      <textarea
        id={`edit-description-${serverId}`}
        name="description"
        defaultValue={server.description ?? ""}
        rows={2}
        className={UI_INPUT}
      />
      <label className="ui-label block" htmlFor={`edit-tags-${serverId}`}>
        {t("serverCardActions.edit.tags")}
      </label>
      <input
        id={`edit-tags-${serverId}`}
        name="tags"
        type="text"
        defaultValue={(server.tags ?? []).join(",")}
        className={UI_INPUT}
      />
      {/* Administrators only. Without the field nothing is sent, and the server keeps the stored tags. */}
      {server.canTransfer ? (
        <div data-policy-tags-field="" className="space-y-1">
          <label className="ui-label block" htmlFor={`edit-policy-tags-${serverId}`}>
            {t("serverCardActions.edit.policyTags")}
          </label>
          <input
            id={`edit-policy-tags-${serverId}`}
            name="policyTags"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder="prod, pci"
            defaultValue={(server.policyTags ?? []).join(",")}
            aria-describedby={`edit-policy-tags-help-${serverId}`}
            className={`${UI_INPUT} font-mono`}
          />
          <p id={`edit-policy-tags-help-${serverId}`} className="text-xs text-[var(--text-muted)]">
            {t("serverCardActions.edit.policyTagsHelp")}
          </p>
        </div>
      ) : null}
      {!windows && storageNode ? (
        <div data-inset className="space-y-2 p-3">
          <label className="ui-label block" htmlFor={`edit-storage-path-${serverId}`}>
            {t("serverCardActions.edit.storagePath")}
          </label>
          <input
            id={`edit-storage-path-${serverId}`}
            name="storagePath"
            type="text"
            defaultValue={storageNode.basePath}
            placeholder="/root/drive"
            className={UI_INPUT}
          />
          <p className="text-xs leading-5 text-[var(--text-muted)]">
            {t("serverCardActions.edit.storagePathHint")}
          </p>
          <label className="flex items-start gap-2 text-xs text-[var(--text-secondary)]">
            {/* Off unless asked for: on, every save of any field logged in over SSH to recreate the directory. */}
            <input
              name="repairStoragePath"
              type="checkbox"
              className="mt-0.5 h-4 w-4 rounded border-[var(--border)] bg-[var(--input-bg)]"
            />
            <span>{t("serverCardActions.edit.repairStoragePath")}</span>
          </label>
        </div>
      ) : null}
      {!windows ? <ServerSyncTargetAuthField id={`edit-sync-target-auth-${serverId}`} defaultValue={server.syncTargetAuth ?? "inherit"} /> : null}
      <div data-inset className="p-3"><ServerCostFields server={server} /></div>
      <SubmitButton pendingLabel={t("serverCardActions.edit.pending")} variant="primary" className="w-full">
        {t(observedHostKeySha256 ? "serverCardActions.edit.submitConfirmed" : "serverCardActions.edit.submit")}
      </SubmitButton>
      {editState.error && !observedHostKeySha256 ? (
        <Notice tone="danger" compact>
          {editState.error}
        </Notice>
      ) : null}
      {editState.success ? (
        <Notice tone={editState.warning ? "warning" : "success"} compact>
          {editState.success}
        </Notice>
      ) : null}
    </form>
  );
}
