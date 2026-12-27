import { cancelDownload, retryDownload } from "@/lib/downloads/client";
import { api } from "@/lib/http/api-client";
import type { TFn } from "@/lib/i18n/core";
import type { OperationTask } from "@/lib/operation-task/dto";

/** The menu and confirmation dialog use the same verb and degree of caution. */
export function taskActionCopy(task: OperationTask | null) {
  const kind = task?.action?.kind;
  if (kind) {
    return {
      title: `operationTasksPage.task.${kind}Title`,
      description: `operationTasksPage.task.${kind}Desc`,
      confirm: `operationTasksPage.task.${kind}`,
      danger: kind === "cancelDownload",
    };
  }
  if (task?.playbookRun) return {
    title: "operationTasksPage.task.stopPlaybookRunConfirmTitle", description: "operationTasksPage.task.stopPlaybookRunConfirmDesc",
    confirm: "operationTasksPage.task.stopPlaybookRun", danger: true,
  };
  const command = task?.rawStatus === "PENDING_APPROVAL" ? "withdraw" : "stopCommand";
  return {
    title: `operationTasksPage.task.${command}Title`, description: `operationTasksPage.task.${command}Desc`,
    confirm: `operationTasksPage.task.${command}`, danger: true,
  };
}

export async function runTaskAction(task: OperationTask, t: TFn) {
  const { action, playbookRun } = task;
  if (action) {
    switch (action.kind) {
      case "cancelDownload":
        await cancelDownload(action.id);
        return t("operationTasksPage.task.downloadCancelled");
      case "retryDownload":
        await retryDownload(action.id, t("operationTasksPage.task.downloadUnavailable"));
        return t("operationTasksPage.task.downloadQueued");
      case "retryBackup":
        await api.post(`/api/backups/${encodeURIComponent(action.id)}/retry`);
        return t("operationTasksPage.task.backupQueued");
    }
  }
  if (playbookRun) {
    await api.post(`/api/playbooks/${encodeURIComponent(playbookRun.playbookId)}/runs/${encodeURIComponent(playbookRun.id)}/cancel`);
  } else {
    await api.patch("/api/commands", { action: "cancel", commandRequestId: task.commandRequestId ?? task.sourceId });
  }
}
