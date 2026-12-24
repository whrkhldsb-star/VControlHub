"use client";
import { useEffect, useId, useState } from "react";
import { ActionButton } from "@/components/action-button";
import { SubmitButton } from "@/components/submit-button";
import { useUnsavedChangesGuard } from "@/components/use-unsaved-changes-guard";
import type { SshKeyOption } from "./ssh-key-options";
import { useServerForm } from "./use-server-form";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { Disclosure } from "@/components/ui/disclosure";
import { Notice } from "@/components/ui-primitives";
import { cn } from "@/lib/ui/cn";
import { CreateTargetCustomerField, type CreateTargetCustomer } from "./create-target-customer";

export function SshKeyCreateForm({ targetCustomer, selectedTeamId, onCreated, onBack }: {
  targetCustomer?: CreateTargetCustomer;
  selectedTeamId?: string;
  onCreated?: (key: SshKeyOption) => void;
  onBack?: () => void;
} = {}) {
  const { t } = useI18n();
  const id = useId();
  const inline = Boolean(onBack);
  const [state, formAction] = useServerForm("ssh-key");
  const [hasFile, setHasFile] = useState(false);
  const [dirty, setDirty] = useState(false);
  const { requestDiscard, discardDialog } = useUnsavedChangesGuard({ dirty, onDiscard: onBack });
  // React clears the fields of a form whose action has answered, a refusal included: a name that was taken
  // cost the pasted key and its passphrase. A chosen file cannot be put back, and has to be picked again.
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(state, Boolean(state.error));
  useEffect(() => {
    if (inline) formRef.current?.querySelector<HTMLInputElement>("input[name=name]")?.focus();
  }, [formRef, inline]);
  useEffect(() => {
    if (state.sshKey) onCreated?.(state.sshKey);
  }, [state.sshKey, onCreated]);
  return (
    <form ref={formRef} action={formAction} onSubmit={captureBeforeSubmit} data-card className="grid gap-4" onReset={() => setHasFile(false)}
      onChange={event => {
        if (!onBack) return;
        const data = new FormData(event.currentTarget);
        setDirty(["name", "publicKey", "privateKey", "passphrase", "keyFile"].some(field => {
          const value = data.get(field);
          return typeof value === "string" ? value.length > 0 : Boolean(value?.size);
        }));
      }}>
      <h2 className="ui-title-section">{t("serversPage.sshKeyCreate.title")}</h2>
      <CreateTargetCustomerField target={targetCustomer} selectedTeamId={selectedTeamId} idPrefix={id} />
      {state.error && <Notice tone="danger">{state.error}</Notice>}
      {state.success && <Notice tone="success">{state.success}</Notice>}
      <div className="space-y-1.5">
        <label className="ui-label" htmlFor={`${id}-name`}>{t("common.name")}</label>
        <input id={`${id}-name`} name="name" required className={UI_INPUT} />
      </div>
      <div className="space-y-1.5">
        <label className="ui-label" htmlFor={`${id}-public`}>{t("serversPage.sshKeyCreate.publicKeyLabel")}</label>
        <textarea id={`${id}-public`} name="publicKey" rows={2} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder={t("serversPage.sshKeyCreate.publicKeyPlaceholder")} className={cn(UI_INPUT, "resize-y font-mono")} />
      </div>
      <div className="space-y-1.5">
        <label className="ui-label" htmlFor={`${id}-private`}>{t("serversPage.sshKeyCreate.privateKeyLabel")}</label>
        <textarea id={`${id}-private`} name="privateKey" rows={4} required={!hasFile} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder={t("serversPage.sshKeyCreate.privateKeyPlaceholder")} className={cn(UI_INPUT, "resize-y font-mono")} />
      </div>
      <div className="space-y-1.5">
        <label className="ui-label" htmlFor={`${id}-file`}>{t("serversPage.sshKeyCreate.fileUploadLabel")}</label>
        <input id={`${id}-file`} type="file" name="keyFile" className={UI_INPUT} onChange={event => setHasFile(Boolean(event.target.files?.[0]?.size))} />
      </div>
      <Disclosure variant="inset" title={t("serversPage.sshKeyCreate.passphraseLabel")}>
        <input aria-label={t("serversPage.sshKeyCreate.passphraseLabel")} name="passphrase" type="password" autoComplete="new-password" placeholder={t("serversPage.sshKeyCreate.passphrasePlaceholder")} className={cn(UI_INPUT, "mt-2")} />
      </Disclosure>
      <SubmitButton pendingLabel={t("serversPage.sshKeyCreate.submitting")}>{t("serversPage.sshKeyCreate.title")}</SubmitButton>
      {onBack && <ActionButton type="button" variant="secondary" onClick={requestDiscard}>{t("serversPage.create.backToServer")}</ActionButton>}
      {discardDialog}
    </form>
  );
}
