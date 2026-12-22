import { useState } from "react";
import { ActionButton } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { AI_OPS_SAFE_AUTONOMOUS_ACTIONS, type AiOpsRecommendedAction } from "@/lib/ai/ops/types";
import { useI18n } from "@/lib/i18n/use-locale";

type Props = {
	logId: string;
	action: AiOpsRecommendedAction;
	canAutonomous: boolean;
	busy: boolean;
	onApprove: (logId: string, actionId: string) => void;
	onExecute: (logId: string, actionId: string, once: boolean) => void;
};

export function RecommendationControls({ logId, action, canAutonomous, busy, onApprove, onExecute }: Props) {
	const { t } = useI18n();
	const [choice, setChoice] = useState<"normal" | "once" | null>(null);
	const needsApproval = action.requiresApproval && !action.approved;
	const allowOnce = needsApproval && canAutonomous && AI_OPS_SAFE_AUTONOMOUS_ACTIONS.some((name) => action.action === name);
	const impact = action.action === "alert.evaluate"
		? t("aiOpsPage.execute.alert")
		: action.action === "cache.purge:stale"
			? t("aiOpsPage.execute.cleanup", { count: action.cleanup?.ids.length ?? 0 })
			: action.action;
	return (
		<div className="flex w-full min-w-0 max-w-full flex-col gap-2 sm:w-auto">
			{needsApproval ? (
				<ActionButton disabled={busy} onClick={() => onApprove(logId, action.id)}>
					{t("aiOpsPage.actions.approve")}
				</ActionButton>
			) : (
				<ActionButton variant={action.requiresApproval ? "primary" : "secondary"} disabled={busy} onClick={() => setChoice("normal")}>
					{t("aiOpsPage.actions.execute")}
				</ActionButton>
			)}
			{allowOnce && (
				<ActionButton variant="danger" disabled={busy} onClick={() => setChoice("once")}>
					{t("aiOpsPage.actions.forceAutonomous")}
				</ActionButton>
			)}
			<ConfirmDialog
				open={choice !== null}
				title={t(choice === "once" ? "aiOpsPage.actions.forceAutonomous" : "aiOpsPage.execute.confirm")}
				description={<>
					<span className="block">{impact}</span>
					<span className="mt-2 block">{t(`aiOpsPage.risk.${action.risk}`)} · {t(choice === "once" ? "aiOpsPage.execute.once" : "aiOpsPage.execute.single")}</span>
				</>}
				confirmLabel={t("aiOpsPage.execute.confirm")}
				cancelLabel={t("common.cancel")}
				confirmVariant={choice === "once" || action.action === "cache.purge:stale" ? "danger-solid" : "primary"}
				onCancel={() => setChoice(null)}
				onConfirm={() => {
					setChoice(null);
					onExecute(logId, action.id, choice === "once");
				}}
			/>
		</div>
	);
}
