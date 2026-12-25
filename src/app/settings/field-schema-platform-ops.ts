import { numberField, runtimeNumber, type FieldDef, type SectionDef } from "./field-schema-core";
import { DEFAULT_APPROVAL_POLICIES as defaults } from "@/lib/settings/command-policy";
import { FULL_AUTO_TTL_MINUTES, validFullAutoTtl } from "@/lib/settings/field-predicates";
import { IconFolder, IconGauge, IconHistory, IconListChecks, IconLock, IconSiren, IconSparkles } from "@/components/nav-icons";

export const SECURITY_POLICY_SETTINGS_SECTIONS: SectionDef[] = [
  {
    id: "securityPolicy",
    icon: IconLock,
    titleKey: "settingsClient.schema.section.securityPolicy.title",
    descriptionKey: "settingsClient.schema.section.securityPolicy.description",
    defaultOpen: true,
    layout: "grid-2",
    saveMessageKey: "settingsClient.schema.section.securityPolicy.saveMessage",
    fields: [
      runtimeNumber("security.loginLockoutClientFailures", "high"),
      runtimeNumber("security.loginLockoutAccountFailures", "high"),
      runtimeNumber("security.loginLockoutMinutes", "high"),
      runtimeNumber("security.rememberSessionTtlSeconds", "high"),
      {
        key: "security.sshEnforceHostKeyPin",
        labelKey: "settingsClient.field.security.sshEnforceHostKeyPin.label",
        type: "switch",
        defaultValue: "",
        helperTextKey: "settingsClient.field.security.sshEnforceHostKeyPin.helper",
        riskLevel: "high",
      },
      {
        key: "sync.targetAuthDefault",
        labelKey: "settingsClient.field.sync.targetAuthDefault.label",
        type: "select",
        defaultValue: "credential",
        options: [
          { value: "credential", labelKey: "settingsClient.option.syncTargetAuth.credential" },
          { value: "one-time-key", labelKey: "settingsClient.option.syncTargetAuth.oneTimeKey" },
        ],
        helperTextKey: "settingsClient.field.sync.targetAuthDefault.helper",
        riskLevel: "high",
      },
      {
        key: "security.turnstileSiteKey",
        labelKey: "settingsClient.field.security.turnstileSiteKey.label",
        type: "text",
        defaultValue: "",
        helperTextKey: "settingsClient.field.security.turnstileSiteKey.helper",
        riskLevel: "high",
      },
      {
        key: "security.turnstileSecretKey",
        labelKey: "settingsClient.field.security.turnstileSecretKey.label",
        type: "password",
        defaultValue: "",
        helperTextKey: "settingsClient.field.security.turnstileSecretKey.helper",
        riskLevel: "high",
      },
    ],
  },
];

export const OPERATIONS_SETTINGS_SECTIONS: SectionDef[] = [
  {
    id: "jobs",
    icon: IconListChecks,
    titleKey: "settingsClient.schema.section.jobs.title",
    descriptionKey: "settingsClient.schema.section.jobs.description",
    defaultOpen: true,
    layout: "grid-2",
    saveMessageKey: "settingsClient.schema.section.jobs.saveMessage",
    fields: [
      runtimeNumber("jobs.defaultMaxAttempts"),
      runtimeNumber("quickService.healthGateTimeoutMs"),
    ],
  },
];

export const ALERT_SETTINGS_SECTIONS: SectionDef[] = [
  {
    id: "alerts",
    icon: IconSiren,
    titleKey: "settingsClient.schema.section.alerts.title",
    descriptionKey: "settingsClient.schema.section.alerts.description",
    defaultOpen: true,
    layout: "grid-2",
    saveMessageKey: "settingsClient.schema.section.alerts.saveMessage",
    fields: [
      runtimeNumber("alerts.defaultEscalationMinutes"),
      runtimeNumber("alerts.notifyMaxAttempts"),
      runtimeNumber("alerts.repeatPushLimit"),
      {
        key: "alerts.pushApprovals",
        labelKey: "settingsClient.field.alerts.pushApprovals.label",
        type: "switch",
        defaultValue: "false",
        helperTextKey: "settingsClient.field.alerts.pushApprovals.helper",
      },
    ],
  },
];

export const STORAGE_SETTINGS_SECTIONS: SectionDef[] = [
  {
    id: "storage",
    icon: IconFolder,
    titleKey: "settingsClient.schema.section.storage.title",
    descriptionKey: "settingsClient.schema.section.storage.description",
    defaultOpen: true,
    layout: "grid-2",
    saveMessageKey: "settingsClient.schema.section.storage.saveMessage",
    fields: [
      runtimeNumber("storage.uploadMaxBytes", "high"),
      runtimeNumber("storage.fileVersionKeep"),
      runtimeNumber("storage.fileVersionMaxBytes"),
      runtimeNumber("storage.contentSearchMaxFileBytes"),
    ],
  },
];

export const MONITORING_SETTINGS_SECTIONS: SectionDef[] = [
  {
    id: "monitoring",
    icon: IconGauge,
    titleKey: "settingsClient.schema.section.monitoring.title",
    descriptionKey: "settingsClient.schema.section.monitoring.description",
    defaultOpen: true,
    layout: "grid-2",
    noticeBannerKey: "settingsClient.schema.section.monitoring.noticeBanner",
    saveMessageKey: "settingsClient.schema.section.monitoring.saveMessage",
    fields: [
      runtimeNumber("monitoring.healthSampleIntervalMinutes", "high"),
      runtimeNumber("monitoring.serviceWatchIntervalMinutes"),
      runtimeNumber("monitoring.capacityWindowHours", "low"),
      runtimeNumber("monitoring.capacityHorizonDays", "low"),
    ],
  },
  {
    id: "retention",
    icon: IconHistory,
    titleKey: "settingsClient.schema.section.retention.title",
    descriptionKey: "settingsClient.schema.section.retention.description",
    defaultOpen: true,
    layout: "grid-2",
    saveMessageKey: "settingsClient.schema.section.retention.saveMessage",
    fields: [
      runtimeNumber("retention.auditLogDays", "high"),
      runtimeNumber("retention.healthSamplesDays"),
      runtimeNumber("retention.trafficSnapshotsDays"),
      runtimeNumber("retention.terminalJobsDays"),
    ],
  },
];

// View metadata supplied by the settings shell. It is never a schema/save key.
export { AI_POLICY_EDITABLE } from "./settings-toc";
import { AI_POLICY_EDITABLE } from "./settings-toc";
function policySelect(key: string, defaultValue: string, options: string[], platformOnly = false): FieldDef {
  return { key, labelKey: `settingsClient.field.${key}.label`, type: "select", defaultValue, riskLevel: "high",
    options: options.map(value => ({ value, labelKey: `settingsClient.option.approval.${value}` })),
    ...(platformOnly && { disabled: (settings: Record<string, string>) => settings[AI_POLICY_EDITABLE] !== "true", helperTextKey: "settingsClient.approval.platformOnly" }) };
}
const policies = ["always", "high_risk", "never"];
export const AI_SETTINGS_SECTIONS: SectionDef[] = [
  {
    id: "ai",
    icon: IconSparkles,
    titleKey: "settingsClient.schema.section.ai.title",
    descriptionKey: "settingsClient.schema.section.ai.description",
    defaultOpen: true,
    saveMessageKey: "settingsClient.schema.section.ai.saveMessage",
    fields: [runtimeNumber("ai.knowledgeMaxResults", "low"), runtimeNumber("ai.inlineWaitSeconds")],
  },
  {
    id: "commandApproval", icon: IconLock, defaultOpen: true, layout: "grid-2",
    titleKey: "settingsClient.schema.section.commandApproval.title",
    descriptionKey: "settingsClient.schema.section.commandApproval.description",
    saveMessageKey: "settingsClient.schema.section.commandApproval.saveMessage",
    fields: [
      policySelect("command.approvalPolicy", defaults.commandApprovalPolicy, policies),
      policySelect("ai.commandApprovalPolicy", defaults.aiCommandApprovalPolicy, ["inherit", ...policies]),
      policySelect("deploy.approvalPolicy", defaults.deployApprovalPolicy, ["inherit", ...policies]),
      policySelect("command.selfReview", defaults.commandSelfReview, ["platform_admins", "approvers"]),
      {
        key: "command.maskOutputAtRest",
        labelKey: "settingsClient.field.command.maskOutputAtRest.label",
        type: "switch",
        defaultValue: "true",
        helperTextKey: "settingsClient.field.command.maskOutputAtRest.helper",
        riskLevel: "high",
      },
      {
        ...policySelect("ai.maxAutomationMode", defaults.aiMaxAutomationMode, ["confirm", "auto", "full_auto"], true),
        options: [
          { value: "plan", labelKey: "settingsClient.option.approval.plan", legacy: true },
          { value: "confirm", labelKey: "settingsClient.option.approval.confirm" },
          { value: "auto", labelKey: "settingsClient.option.approval.auto" },
          { value: "full_auto", labelKey: "settingsClient.option.approval.full_auto" },
        ],
      },
      {
        ...numberField("ai.maxFullAutoTtlMinutes", FULL_AUTO_TTL_MINUTES, "high"),
        validate: value => validFullAutoTtl(value) ? null : {
          key: "settingsClient.validate.parseInteger.outOfRange", params: { min: FULL_AUTO_TTL_MINUTES.min, max: FULL_AUTO_TTL_MINUTES.max },
        },
        disabled: (settings) => settings[AI_POLICY_EDITABLE] !== "true",
      },
      policySelect("ai.fullAutoAllowCritical", String(defaults.aiFullAutoAllowCritical), ["false", "true"], true),
    ],
  },
];
