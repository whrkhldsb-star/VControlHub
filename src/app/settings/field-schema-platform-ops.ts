import { runtimeNumber, type FieldDef, type SectionDef } from "./field-schema-core";
import { DEFAULT_APPROVAL_POLICIES as defaults } from "@/lib/settings/command-policy";
import { FULL_AUTO_TTL_MINUTES, validFullAutoTtl } from "@/lib/settings/field-predicates";
import { IconFolder, IconGauge, IconHistory, IconListChecks, IconLock, IconSiren, IconSparkles } from "@/components/nav-icons";

/**
 * Sections added in the 2026-10 settings expansion: security policy, jobs,
 * alerts, storage, monitoring, data retention and AI. Every numeric field is
 * a runtime setting (database over environment variable over default) whose
 * range lives in src/lib/settings/runtime-definitions.ts; the schema repeats it
 * for client-side validation.
 */
function knob(key: string, defaultValue: string, min: number, max: number, riskLevel: FieldDef["riskLevel"] = "medium"): FieldDef {
	return Object.assign(runtimeNumber(key, `settingsClient.field.${key}.label`, defaultValue, min, max), {
		helperTextKey: `settingsClient.field.${key}.helper`,
		riskLevel,
	});
}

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
			knob("security.loginLockoutClientFailures", "5", 3, 50, "high"),
			knob("security.loginLockoutAccountFailures", "25", 5, 500, "high"),
			knob("security.loginLockoutMinutes", "15", 1, 1440, "high"),
			knob("security.rememberSessionTtlSeconds", "2592000", 3600, 31_536_000, "high"),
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
			knob("jobs.defaultMaxAttempts", "3", 1, 10),
			knob("quickService.healthGateTimeoutMs", "90000", 10_000, 600_000),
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
			knob("alerts.defaultEscalationMinutes", "30", 1, 1440),
			knob("alerts.notifyMaxAttempts", "8", 1, 20),
			knob("alerts.repeatPushLimit", "3", 0, 50),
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
			knob("storage.uploadMaxBytes", "2147483648", 1_048_576, 1_099_511_627_776, "high"),
			knob("storage.fileVersionKeep", "20", 1, 200),
			knob("storage.fileVersionMaxBytes", "52428800", 1_048_576, 1_073_741_824),
			knob("storage.contentSearchMaxFileBytes", "1048576", 65_536, 67_108_864),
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
			knob("monitoring.healthSampleIntervalMinutes", "5", 1, 60, "high"),
			knob("monitoring.serviceWatchIntervalMinutes", "3", 1, 60),
			knob("monitoring.capacityWindowHours", "168", 24, 720, "low"),
			knob("monitoring.capacityHorizonDays", "14", 1, 90, "low"),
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
			knob("retention.auditLogDays", "365", 0, 3650, "high"),
			knob("retention.healthSamplesDays", "30", 1, 365),
			knob("retention.trafficSnapshotsDays", "14", 1, 365),
			knob("retention.terminalJobsDays", "30", 1, 365),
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
		fields: [knob("ai.knowledgeMaxResults", "8", 1, 20, "low"), knob("ai.inlineWaitSeconds", "90", 5, 600)],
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
				...knob("ai.maxFullAutoTtlMinutes", String(FULL_AUTO_TTL_MINUTES.default), FULL_AUTO_TTL_MINUTES.min, FULL_AUTO_TTL_MINUTES.max, "high"),
				validate: value => validFullAutoTtl(value) ? null : {
					key: "settingsClient.validate.parseInteger.outOfRange", params: { min: FULL_AUTO_TTL_MINUTES.min, max: FULL_AUTO_TTL_MINUTES.max },
				},
				disabled: (settings) => settings[AI_POLICY_EDITABLE] !== "true",
			},
			policySelect("ai.fullAutoAllowCritical", String(defaults.aiFullAutoAllowCritical), ["false", "true"], true),
		],
	},
];
