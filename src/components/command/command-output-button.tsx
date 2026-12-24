"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { ActionButton, type ButtonSize } from "@/components/action-button";
import { useI18n } from "@/lib/i18n/use-locale";

import { CommandDetailDialog } from "@/components/command/command-detail-dialog";

/**
 * "View output" for one command request, wherever the request is mentioned: an approval card, a submission
 * receipt, a schedule's or a deployment's run. It opens the task centre's own detail dialog (per-server stdout,
 * stderr and exit code, masked and bounded by GET /api/commands/[id]), which used to be reachable only from there.
 */
export function CommandOutputButton({
  commandRequestId,
  canCreateCommands = false,
  canCancel = false,
  showApprovalLink = true,
  size = "sm",
  label,
}: {
  commandRequestId: string;
  /** command:create: the dialog offers "run again". */
  canCreateCommands?: boolean;
  canCancel?: boolean;
  /** Off on the approvals page itself, where the link would lead to the card the dialog was opened from. */
  showApprovalLink?: boolean;
  size?: ButtonSize;
  label?: string;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <ActionButton size={size} variant="secondary" onClick={() => setOpen(true)} data-command-output={commandRequestId}>
        {label ?? t("operationTasksPage.task.inspectOutput")}
      </ActionButton>
      <CommandDetailDialog
        commandRequestId={open ? commandRequestId : null}
        open={open}
        onClose={() => setOpen(false)}
        canCreateCommands={canCreateCommands}
        canCancel={canCancel}
        showApprovalLink={showApprovalLink}
        onCancelled={() => router.refresh()}
      />
    </>
  );
}
