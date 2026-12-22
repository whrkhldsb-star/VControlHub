import { useCallback, useRef, useState } from "react";

import type { ToastFn } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { ApiError } from "@/lib/http/api-client-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { useI18n } from "@/lib/i18n/use-locale";
import type { HostedActionDecision, ToolApprovalNeeded } from "../ai-types";

export type ApprovalDecisionOptions = {
  /** execute_command only: the command as the requester edited it. Sent only when it differs. */
  editedCommand?: string;
  /** The requester ticked "I understand" on a critical / denylisted command. */
  acknowledgeCritical?: boolean;
  /** reject only: why, when it is not the person declining it (a card set aside to be checked again). */
  reason?: string;
};

/** What a decision led to, so the page can follow it: a run to watch, a review receipt, or a settled card. */
export type ApprovalOutcome =
  | { kind: "executing"; actionId: string; conversationId: string; commandRequestId: string | null }
  | { kind: "review"; actionId: string; conversationId: string; commandRequestId: string | null }
  | { kind: "settled"; actionId: string; conversationId: string; status: string | null }
  | { kind: "failed"; actionId: string; conversationId: string };

export function useAiApprovals(
  activeConvId: string | null,
  addToast: ToastFn,
  refreshActiveMessages: () => Promise<void>,
) {
  const { t } = useI18n();
  const [pendingApprovals, setPendingApprovals] = useState<ToolApprovalNeeded[]>([]);
  const [approvalBusyById, setApprovalBusyById] = useState<Record<string, boolean>>({});
  // Cards whose decision the server accepted. The transcript still shows them pending until it is read again;
  // without this the card came back, its buttons enabled, between the answer and the refresh.
  const [decidedActionIds, setDecidedActionIds] = useState<ReadonlySet<string>>(() => new Set());
  // Cards the server would not confirm because what was reviewed can no longer be checked: they explain that and
  // offer a recheck, as an expired card does (a toast said the server had changed, and the card stayed as it was).
  const [unconfirmableIds, setUnconfirmableIds] = useState<ReadonlySet<string>>(() => new Set());
  const approvalBusyRef = useRef<Set<string>>(new Set());

  const resetApprovals = useCallback(() => {
    setPendingApprovals([]);
    setApprovalBusyById({});
    setDecidedActionIds(new Set());
    setUnconfirmableIds(new Set());
    approvalBusyRef.current.clear();
  }, []);

  const decideApproval = useCallback(
    async (
      approval: ToolApprovalNeeded,
      action: "confirm" | "reject",
      options?: ApprovalDecisionOptions,
    ): Promise<ApprovalOutcome | null> => {
      if (approvalBusyRef.current.has(approval.actionId)) return null;
      const conversationId = activeConvId ?? "";
      approvalBusyRef.current.add(approval.actionId);
      setApprovalBusyById((prev) => ({ ...prev, [approval.actionId]: true }));
      const accept = () => {
        setPendingApprovals((prev) => prev.filter((item) => item.actionId !== approval.actionId));
        setDecidedActionIds((prev) => new Set(prev).add(approval.actionId));
      };
      try {
        const body: Record<string, unknown> = action === "reject"
          ? { action, reason: options?.reason ?? t("aiPage.userDenied") }
          : { action };
        if (action === "confirm" && options?.editedCommand !== undefined) body.editedCommand = options.editedCommand;
        if (action === "confirm" && options?.acknowledgeCritical === true) body.acknowledgeCritical = true;
        const decision = await api.patch<HostedActionDecision>(`/api/ai/hosted-actions/${approval.actionId}`, body);
        accept();
        const status: string | undefined = decision?.action?.status;
        const commandRequestId: string | null =
          (typeof decision?.commandRequestId === "string" && decision.commandRequestId) ||
          (typeof decision?.action?.commandRequestId === "string" && decision.action.commandRequestId) ||
          null;
        let outcome: ApprovalOutcome;
        if (decision?.success === false || status === "FAILED") {
          addToast("error", decision?.action?.errorMessage || decision?.error || t("aiPage.opFailed"));
          outcome = { kind: "failed", actionId: approval.actionId, conversationId };
        } else if (action === "reject") {
          addToast("success", t("aiPage.rejected"));
          outcome = { kind: "settled", actionId: approval.actionId, conversationId, status: status ?? "REJECTED" };
        } else if (decision?.executedInline === true || status === "EXECUTING") {
          // Runs now: the page stays here and follows it (never a bounce to /requests).
          addToast("info", t("aiPage.actionStatus.EXECUTING"));
          outcome = { kind: "executing", actionId: approval.actionId, conversationId, commandRequestId };
        } else if (decision?.requiresApproval === true) {
          // Filed for another reviewer: it has not run, and the receipt says so.
          addToast("success", t("aiPage.live.sentForReviewToast"));
          outcome = { kind: "review", actionId: approval.actionId, conversationId, commandRequestId };
        } else if (status === "PENDING_APPROVAL") {
          addToast("info", t("aiPage.actionStatus.PENDING_APPROVAL"));
          outcome = { kind: "settled", actionId: approval.actionId, conversationId, status };
        } else {
          addToast("success", t(status === "APPROVED" ? "aiPage.actionStatus.APPROVED" : "aiPage.confirmed"));
          outcome = status === "APPROVED" && commandRequestId
            ? { kind: "review", actionId: approval.actionId, conversationId, commandRequestId }
            : { kind: "settled", actionId: approval.actionId, conversationId, status: status ?? null };
        }
        await refreshActiveMessages().catch(() => addToast("error", t("aiPage.historyLoadFailed")));
        return outcome;
      } catch (error) {
        if (action === "confirm" && error instanceof ApiError && error.code === "PRECONDITION_FAILED") {
          setUnconfirmableIds((prev) => new Set(prev).add(approval.actionId));
          return { kind: "failed", actionId: approval.actionId, conversationId };
        }
        addToast("error", getErrorMessage(error, t("aiPage.opFailed")));
        if (error instanceof ApiError && error.body.accepted === true) accept();
        // "Not found" / "no longer pending" (decided in another tab, or by the time limit): the card of a streamed
        // approval stayed for good. The transcript says what became of the action, and the card follows it.
        if (error instanceof ApiError && (error.status === 404 || error.status === 409 || error.status === 422)) {
          await refreshActiveMessages().catch(() => undefined);
        }
        return { kind: "failed", actionId: approval.actionId, conversationId };
      } finally {
        approvalBusyRef.current.delete(approval.actionId);
        setApprovalBusyById((prev) => {
          const { [approval.actionId]: _removed, ...rest } = prev;
          void _removed;
          return rest;
        });
      }
    },
    [activeConvId, addToast, refreshActiveMessages, t],
  );

  return { pendingApprovals, setPendingApprovals, approvalBusyById, decidedActionIds, unconfirmableIds, decideApproval, resetApprovals };
}
