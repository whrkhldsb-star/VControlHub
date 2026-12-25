import { useState } from "react";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { AiOpsRecommendedAction } from "@/lib/ai/ops/types";
import { useI18n } from "@/lib/i18n/use-locale";

type Props = {
  logId: string;
  action: AiOpsRecommendedAction;
  busy: boolean;
  onExecute: (logId: string, actionId: string) => void;
};

export function RecommendationControls({ logId, action, busy, onExecute }: Props) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const impact = action.action === "alert.evaluate"
    ? t("aiOpsPage.execute.alert")
    : action.action === "cache.purge:stale"
      ? t("aiOpsPage.execute.cleanup", { count: action.cleanup?.ids.length ?? 0 })
      : action.action;
  return (
    <div className="flex w-full min-w-0 max-w-full flex-col gap-2 sm:w-auto">
      <ActionButton variant="secondary" disabled={busy} onClick={() => setConfirming(true)}>
        {t("aiOpsPage.actions.execute")}
      </ActionButton>
      <ConfirmDialog
        open={confirming}
        title={t("aiOpsPage.execute.confirm")}
        description={<>
          <span className="block">{impact}</span>
          <span className="mt-2 block">{t(`aiOpsPage.risk.${action.risk}`)} · {t("aiOpsPage.execute.single")}</span>
        </>}
        confirmLabel={t("aiOpsPage.execute.confirm")}
        cancelLabel={t("common.cancel")}
        confirmVariant={action.action === "cache.purge:stale" ? "danger-solid" : "primary"}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          onExecute(logId, action.id);
        }}
      />
    </div>
  );
}
