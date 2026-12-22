"use client";

import { useCallback, useState } from "react";
import { useI18n } from "@/lib/i18n/use-locale";
import { useRouter } from "next/navigation";

import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Dialog } from "@/components/ui/dialog";
import { FormField, Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { clearIfUnchanged } from "@/lib/ui/form-draft";

type Props = {
  commandRequestId: string;
  commandTitle: string;
  /** The request still waits for approval: it is withdrawn. One that was let through is stopped. */
  waiting: boolean;
};

/** The same act, in the same words, as in the task center's menu. */
export function CancelCommandButton({ commandRequestId, commandTitle, waiting }: Props) {
  const { t } = useI18n();
  const act = waiting ? "operationTasksPage.task.withdraw" : "operationTasksPage.task.stopCommand";
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleClose = useCallback(() => {
    setOpen(false);
    setError(null);
  }, []);

  const submit = async () => {
    setPending(true);
    setError(null);
    setMessage(null);
    try {
      await api.patch("/api/commands", {
        action:"cancel",
        commandRequestId,
        reason: reason.trim() || undefined,
      });
      setMessage(t(waiting ? "requestsPage.cancel.withdrawn" : "requestsPage.cancel.stopping"));
      setOpen(false);
      clearIfUnchanged(setReason, reason, "");
      router.refresh();
    } catch (cancelError) {
      setError(getErrorMessage(cancelError, t("operationTasksPage.task.cancelFailed")));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="space-y-2">
      <ActionButton size="sm" variant="danger"
        onClick={() => setOpen(true)} 
        aria-label={`${t(act)}${t("common.colon")}${commandTitle}`}>
        {t(act)}
      </ActionButton>
      {message && <Notice tone="success" compact>{message}</Notice>}

      <Dialog
        open={open}
        onClose={handleClose}
        busy={pending}
        closeOnBackdrop={false}
        title={t(`${act}Title`)}
        description={t(`${act}Desc`, { title: commandTitle })}
        footer={<>
          <ActionButton variant="secondary"
            disabled={pending}
            onClick={() => {
              setOpen(false);
              setError(null);
            }}>
            {t("operationTasksPage.task.back")}
          </ActionButton>
          <ActionButton variant="danger-solid" loading={pending} onClick={submit}>
            {pending ? t("operationTasksPage.task.cancelling") : t(act)}
          </ActionButton>
        </>}
      >
        <FormField label={t("requestsPage.cancel.reasonLabel")} htmlFor={`cancel-command-${commandRequestId}-reason`}>
          <textarea
            id={`cancel-command-${commandRequestId}-reason`}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            className={`${UI_INPUT} min-h-20`}
            placeholder={t("requestsPage.cancel.reasonPlaceholder")}
          />
        </FormField>
        {/* In the dialog, which stays open after a refusal: under the button on the page it was behind it. */}
        {error && <Notice tone="danger" compact className="mt-3">{error}</Notice>}
      </Dialog>
    </div>
  );
}
