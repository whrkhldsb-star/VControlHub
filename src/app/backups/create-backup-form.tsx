"use client";

import { redirectForSession } from "@/app/account/password/redirect-for-session";
import { startTransition, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { usePreservedActionForm } from "@/lib/forms/use-preserved-action-form";
import { useI18n } from "@/lib/i18n/use-locale";

import { api, ApiError } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { UI_INPUT } from "@/lib/ui/classes";
import { ActionButton } from "@/components/action-button";
import { useToast } from "@/components/toast-provider";
import { Notice } from "@/components/ui-primitives";
import { operationTaskHref } from "@/lib/ui/deep-links";

type BackupState = { success?: boolean; taskId?: string; error?: string };
const backupTypeSelectId ="create-backup-type";
const backupNoteInputId ="create-backup-note";

/** State set inside a form action shows only once the action ends: the form's own status is busy at once. */
function SubmitButton() {
  const { t } = useI18n();
  const { pending } = useFormStatus();
  return (
    <ActionButton type="submit" variant="primary" disabled={pending}>
      {pending ? t("common.executing") : t("common.createAndExecute")}
    </ActionButton>
  );
}

export function CreateBackupForm({ canReadTasks = true }: {
  /** The task centre is linked only for an account that may open it. */
  canReadTasks?: boolean;
}) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const router = useRouter();
  const [state, setState] = useState<BackupState>({});
  const [pending, setPending] = useState(false);
  // Busy from the first click: a second click in the same frame still sees the old `pending`.
  const inFlight = useRef(false);
  const { formRef, captureBeforeSubmit } = usePreservedActionForm(state, Boolean(state.error));

  async function submit(data: FormData) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    try {
      const { taskId } = await api.post<{ taskId: string }>("/api/backups", Object.fromEntries(data));
      startTransition(() => setState({ success: true, taskId }));
      addToast("success", t("backupsPage.create.queuedToast"));
      router.refresh();
    } catch (error) {
      if (redirectForSession(error, router, "/backups")) return;
      const message = error instanceof ApiError && error.status === 403
        ? t("backupsPage.action.noPermission")
        : getErrorMessage(error, t("backupsPage.action.enqueueFailed"));
      startTransition(() => setState({ error: message }));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <form ref={formRef} action={submit} onSubmit={captureBeforeSubmit} className="mt-4 grid gap-3 md:grid-cols-[180px_1fr_auto] md:items-end">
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
      <SubmitButton />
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
