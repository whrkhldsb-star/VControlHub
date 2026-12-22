"use client";

import { useCallback, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useToast } from "@/components/toast-provider";
import { TargetSummary } from "@/app/deployments/target-summary";
import { isHighOrCriticalRisk, riskReasonKey } from "@/lib/command/risk-level";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ScheduledTaskListRow as Task } from "@/lib/scheduled-task/task-list";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { randomId } from "@/lib/ui/random-id";

/** Where a manual run went: the request it filed, and whether that waits for a person. */
type RunOutcome = { commandRequestId: string; awaitsApproval: boolean };

/**
 * Whether "Run now" asks first. Only a run that starts at once, with nobody approving it, of a command that cannot
 * be undone: a run that waits for approval asks its approver, and ordinary work does not stop to ask.
 */
export function runNowAsks(task: Pick<Task, "approvalRequired" | "riskLevel">) {
	return task.approvalRequired === false && task.riskLevel !== null && isHighOrCriticalRisk(task.riskLevel);
}

/** The busy key of a task's run, apart from its other row actions. */
export const runNowKey = (task: Pick<Task, "id">) => `run:${task.id}`;

type RunAction = (key: string, work: () => Promise<void>, options: { fallback: string; onError: (message: string) => void }) => unknown;

/**
 * "Run now" for the task list: runs at once and says where the run went, in a toast that leads to its request
 * (its output, or its approval); a high- or critical-risk command that would start unreviewed is confirmed first.
 * A confirmation is one run: pressed again after a refusal, it sends the same operation, which is answered with the
 * run it started if the first answer only got lost.
 */
export function useRunNow({ runAction, onRan }: { runAction: RunAction; onRan: () => void }) {
	const { t } = useI18n();
	const { addToast } = useToast();
	const [pending, setPending] = useState<{ task: Task; operation: string } | null>(null);

	const send = useCallback(async (task: Task, operation: string) => {
		const { run } = await api.patch<{ run?: RunOutcome }>("/api/scheduled-tasks", { retryId: task.id, idempotencyKey: operation });
		setPending(null);
		const waits = run ? run.awaitsApproval : task.approvalRequired !== false;
		const link = run && task.canReadBody ? {
			action: {
				label: t(waits ? "scheduledTasksPage.runs.openRequest" : "operationTasksPage.task.inspectOutput"),
				href: commandRequestHref(run.commandRequestId),
			},
		} : undefined;
		addToast("success", t(waits ? "scheduledTasksPage.runNow.submitted" : "scheduledTasksPage.runNow.started", {
			name: task.name, count: task.serverIds.length,
		}), link);
		onRan();
	}, [addToast, onRan, t]);

	const runNow = useCallback((task: Task) => {
		const operation = `scheduled-task-ui:${randomId()}`;
		if (runNowAsks(task)) {
			setPending({ task, operation });
			return;
		}
		void runAction(runNowKey(task), () => send(task, operation), {
			fallback: t("scheduledTasks.retryFailed"),
			onError: (message) => addToast("error", message),
		});
	}, [addToast, runAction, send, t]);

	const task = pending?.task ?? null;
	const reason = task?.riskReasons[0];
	const reasonLabel = reason ? t(riskReasonKey(reason)) : "";
	const dialog = (
		<ConfirmDialog
			open={task !== null}
			title={t("scheduledTasksPage.runNow.confirmTitle", { name: task?.name ?? "" })}
			description={task ? (
				<div className="space-y-2">
					<p>{t(task.riskLevel === "critical" ? "scheduledTasksPage.runNow.confirmCritical" : "scheduledTasksPage.runNow.confirmHigh", { count: task.serverIds.length })}</p>
					{reason && reasonLabel !== riskReasonKey(reason) ? <p data-risk-reason={reason}>{reasonLabel}</p> : null}
					<TargetSummary targets={task.targets} />
					{task.command && <pre data-inset className="max-h-40 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs">{task.command}</pre>}
				</div>
			) : undefined}
			cancelLabel={t("scheduledTasksPage.cancel")}
			confirmLabel={t("scheduledTasksPage.retry")}
			confirmVariant="danger-solid"
			onCancel={() => setPending(null)}
			onConfirm={() => pending && send(pending.task, pending.operation)}
			errorFallback={t("scheduledTasks.retryFailed")}
			closeOnBackdrop={false}
		/>
	);
	return { runNow, dialog };
}
