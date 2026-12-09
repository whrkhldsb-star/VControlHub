"use client";

import { useActionState, useEffect, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { useI18n } from "@/lib/i18n/use-locale";

import { createBackupAction, type BackupActionState } from "./actions";
import { UI_INPUT } from "@/lib/ui/classes";
import { ActionButton } from "@/components/action-button";
import { useToast } from "@/components/toast-provider";
import { Notice } from "@/components/ui-primitives";
import { operationTaskHref } from "@/lib/ui/deep-links";

const initialState: BackupActionState = { success: false };
const backupTypeSelectId ="create-backup-type";
const backupNoteInputId ="create-backup-note";

export function CreateBackupForm({ canReadTasks = true }: {
  /** The task centre is linked only for an account that may open it. */
  canReadTasks?: boolean;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const router = useRouter();
  const wasPendingRef = useRef(false);
  const [state, formAction, pending] = useActionState(createBackupAction, initialState);
  // React clears the fields of a form whose action has answered, a refusal included: the type went back to
  // "database", and pressing the button again started a backup of another kind than the one chosen.
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(state, Boolean(state.error));

  // Reset/refresh on the pending→settled edge so a second success (state.success stays true) still runs.
  useEffect(() => {
    if (wasPendingRef.current && !pending && state.success) {
      formRef.current?.reset();
      // "Create and execute" only queues the backup: say so, like retry and drill do, instead of an
      // emptied form and nothing else.
      addToast("success", t("backupsPage.create.queuedToast"));
      router.refresh();
    }
    wasPendingRef.current = pending;
  }, [addToast, formRef, pending, router, state.success, t]);

  return (
    <form ref={formRef} action={formAction} onSubmit={captureBeforeSubmit} className="mt-4 grid gap-3 md:grid-cols-[180px_1fr_auto] md:items-end">
      <div className="grid gap-1.5">
        <label htmlFor={backupTypeSelectId} className="ui-label">{t("common.backupType")}</label>
        <select id={backupTypeSelectId} name="type" defaultValue="DATABASE" className={UI_INPUT}>
          <option value="DATABASE">{t("common.databaseBackup")}</option>
          <option value="FILES">{t("common.fileBackup")}</option>
          <option value="FULL">{t("common.fullBackup")}</option>
        </select>
      </div>
      <div className="grid gap-1.5">
        <label htmlFor={backupNoteInputId} className="ui-label">{t("common.backupNote")}</label>
        <input id={backupNoteInputId} name="note" maxLength={500} placeholder={t("common.backupNotePlaceholder")} className={UI_INPUT} />
      </div>
      <ActionButton type="submit" variant="primary" disabled={pending}>
        {pending ? t("common.executing") : t("common.createAndExecute")}
      </ActionButton>
      {state.error && <p className="md:col-span-3 text-xs text-[var(--danger)]">{state.error}</p>}
      {state.success && !pending && (
        <Notice tone="success" compact className="md:col-span-3" data-testid="backup-queued-notice">
          {t("backupsPage.create.queued")}
          {canReadTasks ? (
            <>
              {" "}
              <Link href={state.taskId ? operationTaskHref(state.taskId) : "/operation-tasks"} className="underline">
                {t("backupsPage.create.openTask")}
              </Link>
            </>
          ) : null}
        </Notice>
      )}
    </form>
  );
}
