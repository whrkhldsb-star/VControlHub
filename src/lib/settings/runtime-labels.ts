import type { TFn } from "@/lib/i18n/core";
import type { RuntimeSettingKey, RUNTIME_SETTING_DEFINITIONS } from "./runtime-definitions";
import type { RuntimeSettingSourceDto, RuntimeSettingSummaryDto } from "./runtime-dto";

const sources: Record<RuntimeSettingSourceDto, string> = {
  database: "settingsClient.runtime.source.database",
  environment: "settingsClient.runtime.source.environment",
  default: "settingsClient.runtime.source.default",
  "invalid-database": "settingsClient.runtime.source.invalid",
};

type RuntimeUnit = (typeof RUNTIME_SETTING_DEFINITIONS)[RuntimeSettingKey]["unit"];
const units: Record<RuntimeUnit, string> = {
  attempts: "settingsClient.runtime.unit.attempts",
  bytes: "settingsClient.runtime.unit.bytes",
  days: "settingsClient.runtime.unit.days",
  hours: "settingsClient.runtime.unit.hours",
  items: "settingsClient.runtime.unit.items",
  minutes: "settingsClient.runtime.unit.minutes",
  ms: "settingsClient.runtime.unit.ms",
  seconds: "settingsClient.runtime.unit.seconds",
  times: "settingsClient.runtime.unit.times",
  versions: "settingsClient.runtime.unit.versions",
};

// Read stable setting keys, never the wording of a server's display label.
const applies: Record<RuntimeSettingKey, string> = {
  "runtime.commandExecutionTimeoutMs": "settingsClient.runtime.applies.commandTarget",
  "runtime.commandOutputLimitBytes": "settingsClient.runtime.applies.commandTarget",
  "runtime.commandStaleRunningAfterMs": "settingsClient.runtime.applies.commandScan",
  "runtime.commandExecutionHeartbeatMs": "settingsClient.runtime.applies.backgroundCommand",
  "runtime.commandReconcileIntervalMs": "settingsClient.runtime.applies.scanTimer",
  "runtime.sftpSyncDirectoryTimeoutMs": "settingsClient.runtime.applies.sync",
  "runtime.sshWsHeartbeatIntervalMs": "settingsClient.runtime.applies.sshService",
  "runtime.sshKeepaliveIntervalMs": "settingsClient.runtime.applies.sshService",
  "runtime.sshKeepaliveCountMax": "settingsClient.runtime.applies.sshService",
  "runtime.sshIdleTimeoutSec": "settingsClient.runtime.applies.terminal",
  "runtime.rdpIdleTimeoutSec": "settingsClient.runtime.applies.rdpIdle",
  "runtime.rdpMaxSessionSec": "settingsClient.runtime.applies.rdpLimit",
  "runtime.operationTaskListLimit": "settingsClient.runtime.applies.taskQuery",
  "runtime.aiProviderListLimit": "settingsClient.runtime.applies.providerQuery",
  "runtime.aiConversationListLimit": "settingsClient.runtime.applies.conversationQuery",
  "security.loginLockoutClientFailures": "settingsClient.runtime.applies.failedLogin",
  "security.loginLockoutAccountFailures": "settingsClient.runtime.applies.failedLogin",
  "security.loginLockoutMinutes": "settingsClient.runtime.applies.lockout",
  "security.rememberSessionTtlSeconds": "settingsClient.runtime.applies.login",
  "storage.uploadMaxBytes": "settingsClient.runtime.applies.upload",
  "storage.fileVersionKeep": "settingsClient.runtime.applies.version",
  "storage.fileVersionMaxBytes": "settingsClient.runtime.applies.version",
  "storage.contentSearchMaxFileBytes": "settingsClient.runtime.applies.search",
  "jobs.defaultMaxAttempts": "settingsClient.runtime.applies.job",
  "quickService.healthGateTimeoutMs": "settingsClient.runtime.applies.install",
  "alerts.defaultEscalationMinutes": "settingsClient.runtime.applies.newAlertRule",
  "alerts.notifyMaxAttempts": "settingsClient.runtime.applies.alert",
  "alerts.repeatPushLimit": "settingsClient.runtime.applies.alert",
  "monitoring.healthSampleIntervalMinutes": "settingsClient.runtime.applies.sampleTimer",
  "monitoring.serviceWatchIntervalMinutes": "settingsClient.runtime.applies.serviceWatchTimer",
  "monitoring.capacityWindowHours": "settingsClient.runtime.applies.forecast",
  "monitoring.capacityHorizonDays": "settingsClient.runtime.applies.forecast",
  "retention.auditLogDays": "settingsClient.runtime.applies.audit",
  "retention.healthSamplesDays": "settingsClient.runtime.applies.sample",
  "retention.trafficSnapshotsDays": "settingsClient.runtime.applies.traffic",
  "retention.terminalJobsDays": "settingsClient.runtime.applies.maintenance",
  "ai.knowledgeMaxResults": "settingsClient.runtime.applies.question",
  "ai.inlineWaitSeconds": "settingsClient.runtime.applies.aiCommand",
};

export function runtimeSummaryLabels(summary: RuntimeSettingSummaryDto, t: TFn) {
  const unitKey = Object.hasOwn(units, summary.unit) ? units[summary.unit as RuntimeUnit] : null;
  const appliesKey = Object.hasOwn(applies, summary.key) ? applies[summary.key as RuntimeSettingKey] : null;
  return {
    unit: unitKey ? t(unitKey, { count: summary.value }) : summary.unit,
    rangeUnit: unitKey ? t(unitKey, { count: summary.max }) : summary.unit,
    source: t(sources[summary.source]),
    applies: appliesKey ? t(appliesKey) : summary.applies,
  };
}
