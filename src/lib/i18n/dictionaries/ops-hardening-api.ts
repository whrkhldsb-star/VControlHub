/**
 * i18n dictionary: server-side hardening copy for the background-task /
 * monitoring / AI domain (durable-job maintenance, scheduled-task worker,
 * alert-rule API guards).
 *
 * Domain-owned by the ops-hardening area — only this domain's changes add
 * keys here, which keeps parallel edits off the shared service-translations.ts
 * barrel.
 */
export const zh: Record<string, string> = {
  "backend.scheduled-task.skippedMissingTargetOrCreator":
    "已跳过：任务缺少目标服务器或创建者",
  "backend.scheduled-task.skippedRequesterNotAuthorized":
    "已跳过：创建者已无执行权限（{reason}）",
  "backend.scheduled-task.skippedTargetOsMismatch":
    "已跳过：目标服务器操作系统不符合任务要求（{reason}）",
  "backend.scheduled-task.manualRetryMissingTargetOrCreator":
    "手动重试失败：任务缺少目标服务器或创建者",
  "backend.playbook.runNotFound": "Playbook 运行记录不存在",
  "backend.playbook.runAlreadyFinished": "这次运行已经结束，无法停止",
  "backend.playbook.runCancelFailed": "停止 Playbook 运行失败",
  "backend.command.staleUnknownStderr": "后台执行器可能因服务重启或进程退出而中断，已自动标记为失败。无法确认远端命令是否已停止，重试前请先检查远端进程。",
  "backend.command.scheduledRequestSuperseded": "这条定时任务请求已过期：同一任务已有更新的一次执行请求。请审批最新的请求。",
  "backend.command.riskAckRequired": "这条命令为严重风险或命中黑名单：必须单独审批并明确确认风险后才能批准。",
  "backend.scheduled-task.requestSuperseded": "已过期：该定时任务已提交更新的一次执行请求，本请求未经批准，不会执行。",
  "backend.scheduled-task.skippedPreviousRunActive": "已跳过：上一次执行（命令请求 {id}）尚未结束",
  "backend.scheduled-task.missedRun": "错过了 {time} 的执行：平台当时没有运行，晚于 {minutes} 分钟不再补跑",
  "backend.alert.testInAppNoRecipients": "没有可接收站内通知的告警管理员，未发送",
};

export const en: Record<string, string> = {
  "backend.scheduled-task.skippedMissingTargetOrCreator":
    "Skipped: the task has no target server or no creator",
  "backend.scheduled-task.skippedRequesterNotAuthorized":
    "Skipped: the creator is no longer authorized to execute commands ({reason})",
  "backend.scheduled-task.skippedTargetOsMismatch":
    "Skipped: target operating system mismatch ({reason})",
  "backend.scheduled-task.manualRetryMissingTargetOrCreator":
    "Manual retry failed: the task has no target server or no creator",
  "backend.playbook.runNotFound": "Playbook run not found",
  "backend.playbook.runAlreadyFinished": "This run has already finished and cannot be stopped",
  "backend.playbook.runCancelFailed": "Failed to stop the playbook run",
  "backend.command.staleUnknownStderr": "The background executor may have been interrupted by a service restart or process exit; the target was marked as failed. Cancellation could not be confirmed: check the remote process before retrying.",
  "backend.command.scheduledRequestSuperseded": "This scheduled request has expired: a newer run of the same task has been filed. Review the newest request instead.",
  "backend.command.riskAckRequired": "This command is critical-risk or denylisted: it must be approved individually, with an explicit risk acknowledgement.",
  "backend.scheduled-task.requestSuperseded": "Expired: a newer run of this scheduled task was filed before this request was approved; it will not run.",
  "backend.scheduled-task.skippedPreviousRunActive": "Skipped: the previous run (command request {id}) has not finished",
  "backend.scheduled-task.missedRun": "Missed the run of {time}: the platform was not running, and a run is not made up for after {minutes} {minutes|minute|minutes}",
  "backend.alert.testInAppNoRecipients": "No alert manager can receive the in-app notification; nothing was sent",
};
