import { z } from "zod";
import { getAppName } from "@/lib/settings/app-identity";
import { PUSH_KEY_PATTERN, pushKeyFrom, QQ_OPEN_ID_PATTERN, WECHAT_SERVICES } from "./channel-values";
import { DEFAULT_APPROVAL_POLICIES as policyDefaults, MASK_OUTPUT_AT_REST_SETTING_KEY } from "./command-policy";
import { FULL_AUTO_TTL_MINUTES, isPlatformLogoUrl, isSettingsEmail, SECRET_SETTING_FORMATS, validFullAutoTtl } from "./field-predicates";
import { RUNTIME_SETTING_DEFINITIONS } from "./runtime-definitions";
export { FULL_AUTO_TTL_MINUTES, isPlatformLogoUrl, isSettingsEmail, isSensitiveKey, MASKED_VALUE } from "./field-predicates";

const bool = z.enum(["true", "false"]);
const optionalBool = z.union([z.literal(""), bool]);
export const fullAutoTtlMinutesSchema = z.string().refine(validFullAutoTtl).transform(Number);
const separated = z.string().transform((value) => value.split(/[\n,;，；]+/).map((s) => s.trim()).filter(Boolean));
const turnstile = z.string().trim().max(200).regex(/^\S*$/);
const trimmed = z.string().trim();

function field(defaultValue: string, schema: z.ZodType<string> = z.string()) {
	return { defaultValue, schema };
}

function integer(defaultValue: string, min: number, max: number, resetOnEmpty = false) {
	const empty = resetOnEmpty ? defaultValue : undefined;
	return field(defaultValue, z.string().transform((value) => Math.trunc(Number(value || empty)))
		.pipe(z.number().int().min(min).max(max)).transform(String));
}

// Storage's typed config and string settings use the same providers and numeric bounds.
export const offsiteProviderSchema = z.enum(["s3", "r2", "b2", "minio"]);
export const offsiteHourSchema = z.number().int().min(0).max(23);
export const offsiteRetentionSchema = z.number().int().min(1).max(3650);
export const offsiteInteger = trimmed.regex(/^\d+$/).transform(Number);

const secretSchemas = {
	text: z.string(),
	trimmed,
	botToken: trimmed.refine((v) => !v || /^[A-Za-z0-9:_-]{1,512}$/.test(v)),
	pushKey: z.string().transform(pushKeyFrom).refine((v) => !v || PUSH_KEY_PATTERN.test(v)),
	turnstile,
};
const secretFields = Object.fromEntries(
	Object.entries(SECRET_SETTING_FORMATS).map(([key, format]) => [key, field("", secretSchemas[format])]),
) as Record<keyof typeof SECRET_SETTING_FORMATS, ReturnType<typeof field>>;

const stringFields = {
	...secretFields,
	"platform.name": field(getAppName(), trimmed.min(1).max(80)),
	"platform.logo": field("", trimmed.refine(isPlatformLogoUrl)),
	"session.timeout": integer("86400", 300, 2_592_000),
	"password.minLength": integer("8", 8, 128),
	"password.requireUppercase": field("true", bool),
	"password.requireNumber": field("true", bool),
	"password.requireSpecial": field("false", bool),
	"smtp.host": field("", trimmed),
	"smtp.port": integer("587", 1, 65_535, true),
	"smtp.user": field("", trimmed),
	"smtp.from": field("", trimmed.refine((v) => !v || isSettingsEmail(v))),
	"smtp.alertRecipients": field("", separated.refine((v) => v.every(isSettingsEmail)).transform((v) => v.join(","))),
	"smtp.enabled": field("false", bool),
	"smtp.requireTls": field("false", bool),
	"dashboard.layout.dragReorderEnabled": field("true", bool),
	"offsite.enabled": field("false", bool),
	"offsite.provider": field("s3", offsiteProviderSchema),
	"offsite.endpoint": field(""),
	"offsite.region": field("auto"),
	"offsite.bucket": field(""),
	"offsite.pathPrefix": field("vcontrolhub-backups/"),
	"offsite.dailyWindowHour": field("3", offsiteInteger.pipe(offsiteHourSchema).transform(String)),
	"offsite.retentionDays": field("30", offsiteInteger.pipe(offsiteRetentionSchema).transform(String)),
	"offsite.failureAlertRecipient": field(""),
	"offsite.compress": field("true", bool),
	"ai.ops.mode": field("recommendation", z.enum(["recommendation", "autonomous"])),
	"ai.ops.provider": field("", z.string().regex(/^[A-Za-z0-9._:-]{0,64}$/)),
	"telegram.enabled": field("false", bool),
	"telegram.chatId": field("", separated.refine((v) => v.every((id) => /^-?\d+$|^@[A-Za-z0-9_]{4,}$/.test(id))).transform((v) => v.join(","))),
	"wechat.enabled": field("false", bool),
	"wechat.service": field("serverchan", z.enum(WECHAT_SERVICES)),
	"qq.enabled": field("false", bool),
	"qq.appId": field("", trimmed.regex(/^\d{0,20}$/)),
	"qq.openId": field("", separated.refine((v) => v.every((id) => QQ_OPEN_ID_PATTERN.test(id))).transform((v) => v.join(","))),
	"alerts.pushApprovals": field("false", bool),
	"security.sshEnforceHostKeyPin": field("", optionalBool),
	"rdp.webpImages": field("", optionalBool),
	"platform.defaultLocale": field("zh", trimmed.toLowerCase().pipe(z.enum(["", "zh", "en"]))),
	"platform.defaultTheme": field("dark", trimmed.toLowerCase().pipe(z.enum(["", "dark", "light"]))),
	"security.turnstileSiteKey": field("", turnstile),
	"sync.targetAuthDefault": field("credential", z.enum(["credential", "one-time-key"])),
	"command.approvalPolicy": field(policyDefaults.commandApprovalPolicy, z.enum(["always", "high_risk", "never"])),
	"ai.commandApprovalPolicy": field(policyDefaults.aiCommandApprovalPolicy, z.enum(["inherit", "always", "high_risk", "never"])),
	"deploy.approvalPolicy": field(policyDefaults.deployApprovalPolicy, z.enum(["inherit", "always", "high_risk", "never"])),
	"command.selfReview": field(policyDefaults.commandSelfReview, z.enum(["platform_admins", "approvers"])),
	[MASK_OUTPUT_AT_REST_SETTING_KEY]: field("true", bool),
	"ai.maxAutomationMode": field(policyDefaults.aiMaxAutomationMode, z.enum(["plan", "confirm", "auto", "full_auto"])),
	"ai.maxFullAutoTtlMinutes": field(String(FULL_AUTO_TTL_MINUTES.default), fullAutoTtlMinutesSchema.transform(String)),
	"ai.fullAutoAllowCritical": field(String(policyDefaults.aiFullAutoAllowCritical), bool),
};

// Runtime fields carry their own number rule, including those outside the runtime.* namespace.
const definitions = { ...stringFields, ...RUNTIME_SETTING_DEFINITIONS };
export type SettingKey = keyof typeof definitions;
export const VALID_SETTING_KEYS = Object.keys(definitions) as SettingKey[];
export const SettingKey = z.union(VALID_SETTING_KEYS.map((key) => z.literal(key)));
export const SETTING_DEFAULTS = Object.freeze(Object.fromEntries(
	VALID_SETTING_KEYS.map((key) => [key, String(definitions[key].defaultValue)]),
)) as Readonly<Record<SettingKey, string>>;
export const SETTING_VALUE_SCHEMAS = Object.fromEntries(
	Object.entries(stringFields).map(([key, definition]) => [key, definition.schema]),
) as Record<keyof typeof stringFields, z.ZodType<string>>;

export function isValidSettingKey(key: string): key is SettingKey {
	return Object.hasOwn(definitions, key);
}
