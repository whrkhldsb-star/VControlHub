"use client";
import { useEffect, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { SubmitButton } from "@/components/submit-button";
import type { SshKeyOption } from "./ssh-key-options";
import { useServerForm } from "./use-server-form";
import { SshKeyCreateForm } from "./ssh-key-create-form";
import { ConnectionTypeFields } from "./server-connection-type-fields";
import { ServerManagementModeFields } from "./server-management-mode-fields";
import { ServerCostFields } from "./server-cost-fields";
import { ServerSyncTargetAuthField } from "./server-sync-target-auth-field";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { RdpCredentialFields } from "./rdp-credential-fields";
import { WindowsSftpFields } from "./windows-sftp-fields";
import { Disclosure } from "@/components/ui/disclosure";
import { ServerCreatedNotice } from "./server-created-notice";
import { Notice } from "@/components/ui-primitives";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import { cn } from "@/lib/ui/cn";
import { CreateTargetCustomerField, rememberCustomer, useTargetCustomerChoice, type CreateTargetCustomer } from "./create-target-customer";
/** What came of the last submit, while no other is on its way: "connecting…" stood beside the error of the attempt before. */
const LastAnswer = ({ children }: { children: ReactNode }) => (useFormStatus().pending ? null : <Notice tone="danger">{children}</Notice>);

type ServerCreateFormProps = {
  canLaunchCommands?: boolean;
  /** The customer this tab was rendered for; the new server is created under it. */
  targetCustomer?: CreateTargetCustomer;
  sshKeys: SshKeyOption[];
};

function useServerCreateForm({ sshKeys, targetCustomer }: ServerCreateFormProps) {
  const { t } = useI18n();

  const [operatingSystem, setOperatingSystem] = useState("LINUX");
  const windows = operatingSystem === "WINDOWS";
  // All-customers view of a platform administrator: the customer is picked in this form.
  const choosesCustomer = Boolean(targetCustomer && !targetCustomer.teamId && targetCustomer.options?.length);
  const [targetTeamId, setTargetTeamId] = useTargetCustomerChoice(targetCustomer);
  const [importingKey, setImportingKey] = useState(false);
  const [importedKey, setImportedKey] = useState<SshKeyOption>();
  // A server can only use a key of its own customer (the action refuses any other).
  const activeTeamId = choosesCustomer ? targetTeamId : targetCustomer?.teamId;
  const newKey = importedKey && importedKey.teamId === activeTeamId ? importedKey : undefined;
  const customerKeys = choosesCustomer ? sshKeys.filter((key) => key.teamId === targetTeamId) : sshKeys;
  const offeredSshKeys = newKey && !customerKeys.some(key => key.id === newKey.id) ? [newKey, ...customerKeys] : customerKeys;
  const [state, formAction, clearFeedback] = useServerForm("create");
  const hostError = state.errorField === "host" ? state.error : undefined;
  const [observedHostKeySha256, setObservedHostKeySha256] = useState(
    () => state.hostKeySha256 ?? "",
  );
  const [hostKeyConfirmed, setHostKeyConfirmed] = useState(false);
  const [enableDirectGateway, setEnableDirectGateway] = useState(false);
  const [dirty, setDirty] = useState(false);
  const { discardDialog } = useUnsavedChangesGuard({ dirty });
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(
    state,
    Boolean(state.error),
  );
  useEffect(() => {
    if (hostError) formRef.current?.querySelector<HTMLInputElement>("#serverHost")?.focus();
  }, [formRef, hostError, state]);
  useEffect(() => {
    if (state.hostKeySha256) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the probe's answer fills the field
      setObservedHostKeySha256(state.hostKeySha256);
      setHostKeyConfirmed(false);
    } else if (state.error || state.success) {
      setObservedHostKeySha256("");
      setHostKeyConfirmed(false);
    }
  }, [state.error, state.hostKeySha256, state.success]);
  useEffect(() => {
    if (state.success) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- a saved server leaves an empty form
      setDirty(false);
      setEnableDirectGateway(false);
      if (choosesCustomer) rememberCustomer(targetTeamId);
    }
    // Only for the answer itself: a customer chosen afterwards is the next server's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
  function returnToServer(key?: SshKeyOption) {
    if (key) {
      setImportedKey(key);
      setDirty(true);
      clearFeedback();
      setObservedHostKeySha256("");
      setHostKeyConfirmed(false);
    }
    setImportingKey(false);
    requestAnimationFrame(() => formRef.current?.querySelector<HTMLSelectElement>("#sshKeyId")?.focus());
  }

  return {
    t, operatingSystem, setOperatingSystem, windows, choosesCustomer, targetTeamId, setTargetTeamId,
    importingKey, setImportingKey, newKey, offeredSshKeys, state, formAction, clearFeedback,
    hostError, observedHostKeySha256, setObservedHostKeySha256, hostKeyConfirmed,
    setHostKeyConfirmed, enableDirectGateway, setEnableDirectGateway, setDirty, discardDialog,
    formRef, captureBeforeSubmit, returnToServer, targetCustomer,
  };
}

function CreateConnectionFields({ form }: { form: ReturnType<typeof useServerCreateForm> }) {
  const {
    t, windows, choosesCustomer, targetTeamId, setImportingKey, newKey, offeredSshKeys,
    clearFeedback, observedHostKeySha256, setObservedHostKeySha256, hostKeyConfirmed,
    setHostKeyConfirmed, enableDirectGateway, setEnableDirectGateway, formRef,
  } = form;
  return (
    <>
      {windows ? <>
      <ServerManagementModeFields platform="WINDOWS" />
      <RdpCredentialFields idPrefix="create-rdp" />
      <WindowsSftpFields />
      {observedHostKeySha256 ? <Notice tone="warning" role="group" compact>
        <p className="font-medium text-[var(--text-primary)]">{t("serversPage.create.hostKeyTrustTitle")}</p>
        <code className="mt-2 block break-all">{observedHostKeySha256}</code>
        <input type="hidden" name="approvedHostKeySha256" value={observedHostKeySha256} />
        <label className="mt-2 flex items-start gap-2"><input type="checkbox" required checked={hostKeyConfirmed} onChange={(event) => setHostKeyConfirmed(event.currentTarget.checked)} />{t("serversPage.create.hostKeyConfirm")}</label>
      </Notice> : null}
      </> : <>
      <ServerManagementModeFields />
      <ConnectionTypeFields key={choosesCustomer ? targetTeamId : "keys"} sshKeys={offeredSshKeys}
        importedKeyId={newKey?.id}
        onImportKey={() => {
          if (choosesCustomer && !targetTeamId) {
            formRef.current?.querySelector<HTMLSelectElement>("[name=targetTeamId]")?.reportValidity();
            return;
          }
          setImportingKey(true);
        }}
        onAuthChange={() => {
          setObservedHostKeySha256("");
          setHostKeyConfirmed(false);
          clearFeedback();
        }} />
      {observedHostKeySha256 ? <Notice tone="warning" role="group">
        <div className="space-y-2">
          <span className="block font-medium text-[var(--text-primary)]">
            {t("serversPage.create.hostKeyTrustTitle")}
          </span>
          <span className="block text-xs text-[var(--text-secondary)]">
            {t("serversPage.create.hostKeyTrustDesc")}
          </span>
          <span className="block text-xs font-medium text-[var(--warning)]">
            {t("serversPage.create.hostKeyObserved")}
          </span>
          <code data-inset="" className="block break-all border-[var(--warning-border)] px-3 py-2 text-xs text-[var(--text-primary)]">
            {observedHostKeySha256}
          </code>
          <input type="hidden" name="approvedHostKeySha256" value={observedHostKeySha256} />
          <label className="flex items-start gap-2 text-xs text-[var(--text-primary)]">
            <input
              type="checkbox"
              required
              checked={hostKeyConfirmed}
              onChange={(event) => setHostKeyConfirmed(event.currentTarget.checked)}
              className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
            />
            <span>{t("serversPage.create.hostKeyConfirm")}</span>
          </label>
          <span className="block text-xs text-[var(--warning)]">
            {t("serversPage.create.hostKeyTrustHint")}
          </span>
        </div>
      </Notice> : <p className="text-xs text-[var(--text-muted)]">{t("serversPage.create.hostKeyTrustDesc")}</p>}
      <Disclosure variant="inset" title={t("serversPage.create.advancedTitle")}>
        <div className="mt-4 space-y-4">
      <div className="space-y-1.5">
        <label
          className="ui-label"
          htmlFor="serverStoragePath"
        >
          {t("serversPage.create.storagePath")}
        </label>
        <input
          id="serverStoragePath"
          name="storagePath"
          type="text"
          placeholder={t("serversPage.create.storagePathPlaceholder")}
          className={UI_INPUT}
        />
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          {t("serversPage.create.storagePathDesc")}
        </p>
      </div>
      <ServerSyncTargetAuthField id="serverSyncTargetAuth" />
      {/* The switch has a label of its own. As one <label> around the whole block, a click on a hint or on
          the names of the two fields below ticked the box, and those fields' labels sat inside another label. */}
      <div data-tone="accent" data-inset className="p-4">
        <div className="flex items-start gap-3">
          <input
            id="enableDirectGateway"
            name="enableDirectGateway"
            checked={enableDirectGateway} onChange={event => setEnableDirectGateway(event.target.checked)}
            type="checkbox"
            aria-describedby="enableDirectGatewayHelp"
            className="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]"
          />
          <div className="min-w-0">
            <label htmlFor="enableDirectGateway" className="ui-label cursor-pointer">
              {t("serversPage.create.directGateway.title")}
            </label>
            <p id="enableDirectGatewayHelp" className="mt-1 text-xs text-[var(--text-secondary)]">
              {t("serversPage.create.directGateway.desc")}
            </p>
            <p className="mt-1 text-xs text-[var(--text-muted)]">
              {t("serversPage.create.directGateway.note")}
            </p>
            {enableDirectGateway && <>
            <label
              className="ui-label mt-3 block"
              htmlFor="directGatewayProtocol"
            >
              {t("serversPage.create.directGateway.protocol")}
            </label>
            <select
              id="directGatewayProtocol"
              name="directGatewayProtocol"
              defaultValue="http"
              className={cn(UI_INPUT, "mt-1 w-full text-xs")}
            >
              <option value="http">
                {t("serversPage.create.directGateway.protocolHttp")}
              </option>
              <option value="https">
                {t("serversPage.create.directGateway.protocolHttps")}
              </option>
            </select>
            <p className="mt-1 text-xs leading-4 text-[var(--text-muted)]">
              {t("serversPage.create.directGateway.listenNote")}
            </p>
            <p className="mt-1 text-xs leading-4 text-[var(--text-muted)]">
              {t("serversPage.create.directGateway.protocolHttpsHint")}
            </p>
            <label
              className="ui-label mt-3 block"
              htmlFor="directGatewayDomain"
            >
              {t("serversPage.create.directGateway.publicDomain")}
            </label>
            <input
              id="directGatewayDomain"
              name="directGatewayDomain"
              type="text"
              inputMode="url"
              autoComplete="off"
              placeholder={t("serversPage.create.directGateway.publicDomainPlaceholder")}
              className={cn(UI_INPUT, "mt-1 w-full text-xs")}
            />
            <p className="mt-1 text-xs leading-4 text-[var(--text-muted)]">
              {t("serversPage.create.directGateway.publicDomainHint")}
            </p>
            </>}
          </div>
        </div>
      </div>
        </div>
      </Disclosure>
      <label className="flex items-start gap-3 border-y border-[var(--border)] py-3 text-sm text-[var(--text-secondary)]">
        <input
          name="saveAsDraftOnConnectionFailure"
          type="checkbox"
          className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
        />
        <span>
          <span className="block font-medium text-[var(--text-primary)]">
            {t("serversPage.create.saveDraftOnFailure")}
          </span>
          <span className="mt-1 block text-xs text-[var(--text-muted)]">
            {t("serversPage.create.saveDraftOnFailureHint")}
          </span>
        </span>
      </label>
      </>}
    </>
  );
}

export function ServerCreateForm(props: ServerCreateFormProps) {
  const { canLaunchCommands = false } = props;
  const form = useServerCreateForm(props);
  const {
    t, operatingSystem, setOperatingSystem, windows, targetTeamId, setTargetTeamId, importingKey,
    state, formAction, clearFeedback, hostError, observedHostKeySha256, setObservedHostKeySha256,
    setHostKeyConfirmed, setDirty, discardDialog, formRef, captureBeforeSubmit, returnToServer,
    targetCustomer,
  } = form;

  return (
    <>
    {importingKey && <SshKeyCreateForm targetCustomer={targetCustomer} selectedTeamId={targetTeamId}
      onCreated={returnToServer} onBack={() => returnToServer()} />}
    <form
      ref={formRef}
      hidden={importingKey}
      action={formAction}
      onSubmit={captureBeforeSubmit}
      data-card
      className="grid gap-4"
      onChange={(event) => {
        setDirty(true);
        if (state.success) clearFeedback();
        const field = event.target;
        if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement)) return;
        if (hostError && ["host", "port", "operatingSystem"].includes(field.name)) clearFeedback();
        if (["host", "port", "username", "connectionType", "sshKeyId", "password", "windowsSftpPort", "windowsSftpUsername", "windowsSftpPassword"].includes(field.name)) {
          setObservedHostKeySha256("");
          setHostKeyConfirmed(false);
        }
      }}
    >
      <div>
        <h2 className="ui-title-section">
          {t("serversPage.create.title")}
        </h2>
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          {t(windows ? "serversPage.windows.hint" : "serversPage.create.desc")}
        </p>
      </div>
      <CreateTargetCustomerField target={targetCustomer} idPrefix="server-create" selectedTeamId={targetTeamId} onSelectTeam={setTargetTeamId} />
      <div className="space-y-1.5">
        <label htmlFor="serverOperatingSystem" className="ui-label">{t("serversPage.windows.os")}</label>
        <select id="serverOperatingSystem" name="operatingSystem" className={UI_INPUT} value={operatingSystem} onChange={(event) => { setOperatingSystem(event.target.value); setObservedHostKeySha256(""); setHostKeyConfirmed(false); }}>
          <option value="LINUX">Linux</option><option value="WINDOWS">Windows</option>
        </select>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label
            className="ui-label"
            htmlFor="serverName"
          >
            {t("serversPage.create.name")}
          </label>
          <input
            id="serverName"
            name="name"
            type="text"
            required
            placeholder={t("serversPage.create.namePlaceholder")}
            className={UI_INPUT}
          />
        </div>
        <div className="space-y-1.5">
          <label
            className="ui-label"
            htmlFor="serverDesc"
          >
            {t("serversPage.create.description")}
          </label>
          <input
            id="serverDesc"
            name="description"
            type="text"
            placeholder={t("serversPage.create.descriptionPlaceholder")}
            className={UI_INPUT}
          />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-[1fr_120px]">
        <div className="space-y-1.5">
          <label
            className="ui-label"
            htmlFor="serverHost"
          >
            {t("serversPage.create.host")}
          </label>
          <input
            id="serverHost"
            name="host"
            aria-invalid={hostError ? true : undefined}
            aria-describedby={hostError ? "serverHostError" : undefined}
            type="text"
            required
            placeholder="1.2.3.4"
            className={UI_INPUT}
          />
          {hostError && <p id="serverHostError" role="alert" className="break-words text-sm text-[var(--danger)]">{hostError}</p>}
        </div>
        <div className="space-y-1.5">
          <label
            className="ui-label"
            htmlFor="serverPort"
          >
            {t(windows ? "serversPage.windows.port" : "serversPage.create.port")}
          </label>
          <input
            id="serverPort"
            name="port"
            type="number"
            key={operatingSystem}
            defaultValue={windows ? 3389 : 22}
            min={1}
            max={65535}
            className={UI_INPUT}
          />
        </div>
      </div>
      <CreateConnectionFields form={form} />
      {/* After what it takes to reach the server: it stood between the address and the login. */}
      <details data-tile className="p-4">
        <summary className="cursor-pointer text-sm font-medium text-[var(--text-primary)]">{t("serversPage.create.costAdvancedTitle")}</summary>
        <div className="mt-4"><ServerCostFields /></div>
      </details>
      <div className="space-y-1.5">
        <label
          className="ui-label"
          htmlFor="serverTags"
        >
          {t("serversPage.create.tags")}
        </label>
        <input
          id="serverTags"
          name="tags"
          type="text"
          placeholder={t("serversPage.create.tagsPlaceholder")}
          className={UI_INPUT}
        />
      </div>
      {/* Next to the button that sent it: under the heading it was a screen of fields away. */}
      {state.error && !hostError && !observedHostKeySha256 && (
        <LastAnswer>{state.error}</LastAnswer>
      )}
      {state.success && <ServerCreatedNotice key={state.serverId} state={state} canLaunchCommands={canLaunchCommands} />}
      <SubmitButton
        pendingLabel={t(windows ? "serversPage.windows.saving" : observedHostKeySha256 ? "serversPage.create.submitting" : "serversPage.create.detecting")}
      >
        {t(windows ? "serversPage.windows.save" : observedHostKeySha256 ? "serversPage.create.submitConfirmed" : "serversPage.create.submit")}
      </SubmitButton>
    </form>
    {discardDialog}
    </>
  );
}
