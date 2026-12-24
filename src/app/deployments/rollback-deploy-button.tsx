"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { ApiError } from "@/lib/http/api-client-error";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";

type Props = {
  runId: string;
  templateName: string;
  disabled?: boolean;
  /** The account may approve its own command requests: the rollback can start without waiting for a reviewer. */
  canSelfApprove?: boolean;
};

export function RollbackDeployButton({ runId, templateName, disabled = false, canSelfApprove = false }: Props) {
  const router = useRouter();
  const { t } = useI18n();
  const { addToast } = useToast();
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoApprove, setAutoApprove] = useState(false);
  // Asked for only once the server says this rollback command is critical-risk (it holds the command, not this button).
  const [needsRiskAck, setNeedsRiskAck] = useState(false);
  const [riskAcknowledged, setRiskAcknowledged] = useState(false);

  async function handleRollback() {
    if (pending || disabled) return;
    if (!confirming) {
      setError(null);
      setConfirming(true);
      return;
    }

    setPending(true);
    setError(null);
    try {
      const answer = await api.post<{ rollback?: { status: string } }>(`/api/deployments/${runId}/rollback`, {
        reason: t("deploymentsPage.rollback.reason", { name: templateName }),
        ...(canSelfApprove && autoApprove ? { autoApprove: true, ...(needsRiskAck ? { acknowledgeRisk: riskAcknowledged } : {}) } : {}),
      });
      setConfirming(false);
      setNeedsRiskAck(false);
      setRiskAcknowledged(false);
      // The approval rules decide by the command's risk whether it runs at once: the answer says which it was.
      addToast("success", t(answer?.rollback?.status === "RUNNING" ? "deploymentsPage.rollback.toast.started" : "deploymentsPage.rollback.toast.success"));
      router.refresh();
    } catch (err) {
      const msg = getErrorMessage(err, t("deploymentsPage.rollback.toast.failed"));
      // A self-approved rollback of a critical command was refused for want of the acknowledgement: offer it.
      if (err instanceof ApiError && (err.body.details as { requiresRiskAck?: boolean } | undefined)?.requiresRiskAck) setNeedsRiskAck(true);
      setError(msg);
      addToast("error", msg);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {confirming ? (
        <span id={`rollback-deploy-${runId}-warning`} className="text-xs text-[var(--warning)]">
          {t("deploymentsPage.rollback.confirmWarning", { name: templateName })}
        </span>
      ) : null}
      <ActionButton size="sm" variant="success"
        onClick={handleRollback}
        disabled={pending || disabled}
        aria-describedby={confirming ? `rollback-deploy-${runId}-warning` : undefined}>
        {pending ? t("deploymentsPage.rollback.submitting") : confirming ? t("deploymentsPage.rollback.confirmBtn") : t("deploymentsPage.rollback.triggerBtn")}
      </ActionButton>
      {confirming && canSelfApprove ? (
        <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
          <input type="checkbox" checked={autoApprove} onChange={(event) => { setAutoApprove(event.target.checked); setNeedsRiskAck(false); setRiskAcknowledged(false); }} />
          {t("deploymentsPage.rollback.selfApprove")}
        </label>
      ) : null}
      {confirming && autoApprove && needsRiskAck ? (
        <label className="flex items-center gap-1.5 text-xs text-[var(--danger)]">
          <input type="checkbox" checked={riskAcknowledged} onChange={(event) => setRiskAcknowledged(event.target.checked)} />
          {t("deploymentsPage.launch.riskAck")}
        </label>
      ) : null}
      {confirming ? (
        <ActionButton size="sm" variant="secondary"
          onClick={() => {
            setConfirming(false);
            setError(null);
            setNeedsRiskAck(false);
            setRiskAcknowledged(false);
          }}
          disabled={pending}>
          {t("common.cancel")}
        </ActionButton>
      ) : null}
      {error && <Notice tone="danger" compact>{error}</Notice>}
    </div>
  );
}
