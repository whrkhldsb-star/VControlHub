"use client";
import { useActionState, useState } from "react";
import { SubmitButton } from "@/components/submit-button";
import { createSshKeyAction, type ServerActionState } from "./actions";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { Disclosure } from "@/components/ui/disclosure";
import { Notice } from "@/components/ui-primitives";
import { cn } from "@/lib/ui/cn";
import { CreateTargetCustomerField, type CreateTargetCustomer } from "./create-target-customer";

const initialState: ServerActionState = {};

export function SshKeyCreateForm({ targetCustomer }: { targetCustomer?: CreateTargetCustomer } = {}) {
  const { t } = useI18n();
  const [state, formAction] = useActionState(createSshKeyAction, initialState);
  const [hasFile, setHasFile] = useState(false);
  // React clears the fields of a form whose action has answered, a refusal included: a name that was taken
  // cost the pasted key and its passphrase. A chosen file cannot be put back, and has to be picked again.
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(state, Boolean(state.error));
  return (
    <form ref={formRef} action={formAction} onSubmit={captureBeforeSubmit} data-card className="grid gap-4" onReset={() => setHasFile(false)}>
      <h2 className="ui-title-section">{t("serversPage.sshKeyCreate.title")}</h2>
      <CreateTargetCustomerField target={targetCustomer} idPrefix="ssh-key-create" />
      {state.error && <Notice tone="danger">{state.error}</Notice>}
      {state.success && <Notice tone="success">{state.success}</Notice>}
      <div className="space-y-1.5">
        <label className="ui-label" htmlFor="sshKeyName">{t("common.name")}</label>
        <input id="sshKeyName" name="name" required className={UI_INPUT} />
      </div>
      <div className="space-y-1.5">
        <label className="ui-label" htmlFor="publicKey">{t("serversPage.sshKeyCreate.publicKeyLabel")}</label>
        <textarea id="publicKey" name="publicKey" rows={2} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder={t("serversPage.sshKeyCreate.publicKeyPlaceholder")} className={cn(UI_INPUT, "resize-y font-mono")} />
      </div>
      <div className="space-y-1.5">
        <label className="ui-label" htmlFor="privateKey">{t("serversPage.sshKeyCreate.privateKeyLabel")}</label>
        <textarea id="privateKey" name="privateKey" rows={4} required={!hasFile} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder={t("serversPage.sshKeyCreate.privateKeyPlaceholder")} className={cn(UI_INPUT, "resize-y font-mono")} />
      </div>
      <div className="space-y-1.5">
        <label className="ui-label" htmlFor="sshKeyFile">{t("serversPage.sshKeyCreate.fileUploadLabel")}</label>
        <input id="sshKeyFile" type="file" name="keyFile" className={UI_INPUT} onChange={event => setHasFile(Boolean(event.target.files?.[0]?.size))} />
      </div>
      <Disclosure variant="inset" title={t("serversPage.sshKeyCreate.passphraseLabel")}>
        <input aria-label={t("serversPage.sshKeyCreate.passphraseLabel")} name="passphrase" type="password" autoComplete="new-password" placeholder={t("serversPage.sshKeyCreate.passphrasePlaceholder")} className={cn(UI_INPUT, "mt-2")} />
      </Disclosure>
      <SubmitButton pendingLabel={t("serversPage.sshKeyCreate.submitting")}>{t("serversPage.sshKeyCreate.title")}</SubmitButton>
    </form>
  );
}
