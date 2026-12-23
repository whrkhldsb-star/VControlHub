"use client";

import { useState } from "react";

import { ActionButton } from "@/components/action-button";
import { Plus } from "@/components/icons";
import { SubmitButton } from "@/components/submit-button";
import { Notice } from "@/components/ui-primitives";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { useI18n } from "@/lib/i18n/use-locale";
import { useStorageNodeForm } from "./use-storage-node-form";
import { StorageNodeFields } from "./storage-node-fields";

export function StorageNodeCreateForm({ servers }: { servers: Array<{ id: string; name: string; host: string }> }) {
  const { t } = useI18n();
  const [state, formAction] = useStorageNodeForm("create");
  // React clears the fields of a form whose action has answered, a refusal included: the fields kept in state
  // (driver, WebDAV address) stayed and everything else that had been typed was gone.
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(state, Boolean(state.error));
  const [driver, setDriver] = useState("LOCAL");
  // After a success the form says only that: the emptied fields under it, with their hints for the next node
  // (the one server was just bound: "没有可绑定的服务器"), read as if this one had failed.
  const [againAfter, setAgainAfter] = useState<object | null>(null);
  const created = Boolean(state.success) && againAfter !== state;

  if (created) {
    return (
      <div data-card className="grid gap-4 p-6">
        <h2 className="ui-title-section">{t("storagePage.form.createTitle")}</h2>
        <Notice tone="success">{state.success}</Notice>
        <div className="flex justify-end">
          <ActionButton variant="secondary" icon={<Plus aria-hidden />} onClick={() => { setDriver("LOCAL"); setAgainAfter(state); }}>
            {t("storagePage.form.createAnother")}
          </ActionButton>
        </div>
      </div>
    );
  }
  return (
    <form ref={formRef} action={formAction} onSubmit={captureBeforeSubmit} data-card className="grid gap-4 p-6">
      <div>
        <h2 className="ui-title-section">{t("storagePage.form.createTitle")}</h2>
        <p className="mt-2 text-sm text-[var(--text-secondary)]">{t("storagePage.form.createDescription")}</p>
      </div>
      <StorageNodeFields driver={driver} onDriverChange={setDriver} servers={servers} />
      {state.error ? <Notice tone="danger">{state.error}</Notice> : null}
      <div className="flex justify-end"><SubmitButton pendingLabel={t("storagePage.form.submitPending")}>{t("storagePage.form.submitCreate")}</SubmitButton></div>
    </form>
  );
}
