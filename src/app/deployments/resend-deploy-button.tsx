"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useIdempotencyKey } from "@/lib/hooks/use-idempotency-key";
import { api } from "@/lib/http/api-client";
import { UNSUCCESSFUL_DEPLOYMENT_STATUSES } from "@/lib/deployment/status";
import { useI18n } from "@/lib/i18n/use-locale";
import { useToast } from "@/components/toast-provider";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";

type Props = {
  templateId: string;
  variables: Record<string, string> | null;
  serverIds: string[];
  reason: string;
  label?: string;
};

export function ResendDeployButton({ templateId, variables, serverIds, reason, label }: Props) {
  const router = useRouter();
  const { t } = useI18n();
  const { addToast } = useToast();
  const { keyFor, settle } = useIdempotencyKey();
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleResend() {
    if (pending) return;
    if (!confirming) {
      setError(null);
      setConfirming(true);
      return;
    }

    setPending(true);
    setError(null);
    try {
      const body = JSON.stringify({
        templateId,
        // API z.record defaults only apply when the key is missing — null fails validation.
        variables: variables ?? {},
        serverIds,
        reason,
      });
      const result = await api.post<{ deployment: { status: string } }>("/api/deployments", body, {
        headers: { "Idempotency-Key": keyFor(body) },
      });
      settle();
      if (UNSUCCESSFUL_DEPLOYMENT_STATUSES.has(result?.deployment?.status)) {
        const message = t("deploymentsPage.resend.toast.failed");
        setError(message);
        addToast("error", message);
        return;
      }
      setConfirming(false);
      addToast("success", t(result?.deployment?.status === "RUNNING" ? "deploymentsPage.launch.toast.started" : "deploymentsPage.resend.toast.success"));
      router.refresh();
    } catch (err) {
      const msg = getErrorMessage(err, t("deploymentsPage.resend.toast.failed"));
      setError(msg);
      addToast("error", msg);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {confirming ? (
        <span id={`resend-deploy-${templateId}-warning`} className="text-xs text-[var(--warning)]">
          {t("deploymentsPage.resend.confirmWarning")}
        </span>
      ) : null}
      <ActionButton size="sm" variant="outline"
        onClick={handleResend}
        disabled={pending}
        aria-describedby={confirming ? `resend-deploy-${templateId}-warning` : undefined}
        data-tone="accent">
        {pending
          ? t("deploymentsPage.resend.submitting")
          : confirming
            ? t("deploymentsPage.resend.confirmBtn")
            : (label || t("deploymentsPage.resend.triggerBtn"))}
      </ActionButton>
      {confirming ? (
        <ActionButton size="sm" variant="secondary"
          onClick={() => {
            setConfirming(false);
            setError(null);
          }}
          disabled={pending}>
          {t("common.cancel")}
        </ActionButton>
      ) : null}
      {error && <Notice tone="danger" compact>{error}</Notice>}
    </div>
  );
}
