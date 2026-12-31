"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { CommandText } from "@/components/command-text";
import { TargetSummary } from "@/components/command/target-summary";
import type { DeploymentPreview } from "@/lib/deployment/service";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { ApiError } from "@/lib/http/api-client-error";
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

  const warningId = useId();
  const draft = { templateId, variables: variables ?? {}, serverIds };
  const check = useApiResource({
    key: confirming ? JSON.stringify(draft) : null,
    fetcher: async (signal) => (await api.post<{ preview: DeploymentPreview }>("/api/deployments/preview", draft, { signal })).preview,
  });
  const preview = confirming && !check.loading && !check.error ? check.data : null;

  async function handleResend() {
    if (pending) return;
    if (!confirming) {
      setError(null);
      setConfirming(true);
      return;
    }

    if (!preview?.previewVersion) return;
    setPending(true);
    setError(null);
    try {
      const body = JSON.stringify({ ...draft, reason, previewVersion: preview.previewVersion });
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
      addToast("success", t(result?.deployment?.status === "PENDING" ? "deploymentsPage.resend.toast.success" : "deploymentsPage.launch.toast.started"));
      router.refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        settle();
        setConfirming(false);
      }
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
        <div className="w-full min-w-0 space-y-2 text-xs" id={warningId}>
          <p className="text-[var(--warning)]">{t("deploymentsPage.resend.confirmWarning")}</p>
          {check.loading && <p>{t("common.loading")}</p>}
          {check.error && <Notice tone="danger" compact>{check.error}</Notice>}
          {preview && (
            <>
              <p>{t(preview.requiresApproval ? "deploymentsPage.launch.willWait" : "deploymentsPage.launch.willRun")} · {t(`requestsPage.risk.${preview.riskLevel}`)}</p>
              <TargetSummary targets={preview.targets} />
              {preview.renderedCommand && <CommandText command={preview.renderedCommand} />}
              {preview.renderedRollbackCommand && (
                <div><p>{t("templatesPage.deploy.previewRollback")}</p><CommandText command={preview.renderedRollbackCommand} /></div>
              )}
            </>
          )}
        </div>
      ) : null}
      <ActionButton size="sm" variant="outline"
        onClick={handleResend}
        disabled={pending || (confirming && !preview?.previewVersion)}
        aria-describedby={confirming ? warningId : undefined}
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
