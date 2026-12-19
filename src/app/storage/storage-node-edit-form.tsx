"use client";

import { useState } from "react";

import { SubmitButton } from "@/components/submit-button";
import { Notice } from "@/components/ui-primitives";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { useI18n } from "@/lib/i18n/use-locale";
import { useStorageNodeForm } from "./use-storage-node-form";
import { StorageNodeFields, type StorageNodeFieldValues } from "./storage-node-fields";

type StorageNodeEditValue = StorageNodeFieldValues & { id: string; driver: string };

export function StorageNodeEditForm({ node, servers }: { node: StorageNodeEditValue; servers: Array<{ id: string; name: string; host: string }> }) {
  const { t } = useI18n();
  const [state, formAction] = useStorageNodeForm("update");
  // React clears the fields of a form whose action has answered, a refusal included: the fields kept in state
  // (driver, WebDAV address) stayed and everything else that had been typed was gone.
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(state, Boolean(state.error));
  const [driver, setDriver] = useState(node.driver);

  return (
    <form ref={formRef} action={formAction} onSubmit={captureBeforeSubmit} data-card className="grid gap-4 p-5">
      <input type="hidden" name="storageNodeId" value={node.id} />
      <h3 className="ui-title-section">{t("storagePage.form.editTitle")}</h3>
      <Notice tone="warning">{t("storagePage.form.rootChange")}</Notice>
      <StorageNodeFields driver={driver} onDriverChange={setDriver} servers={servers} values={node} includeExplicitUncheckedDefault lockDefault={node.isDefault} />
      {state.error ? <Notice tone="danger">{state.error}</Notice> : null}
      {state.success ? <Notice tone="success">{state.success}</Notice> : null}
      <div className="flex justify-end"><SubmitButton pendingLabel={t("storagePage.form.submitPending")}>{t("storagePage.form.submitEdit")}</SubmitButton></div>
    </form>
  );
}
