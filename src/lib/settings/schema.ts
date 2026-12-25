import { z } from "zod";
import { getAppName } from "@/lib/settings/app-identity";
import { PUSH_KEY_PATTERN, pushKeyFrom, QQ_OPEN_ID_PATTERN, WECHAT_SERVICES } from "./channel-values";
import { DEFAULT_APPROVAL_POLICIES as policyDefaults, MASK_OUTPUT_AT_REST_SETTING_KEY } from "./command-policy";
import {
  FULL_AUTO_TTL_MINUTES, isPlatformLogoUrl, isSettingsEmail, OFFSITE_RETENTION_DAYS, OFFSITE_WINDOW_HOUR, PASSWORD_MIN_LENGTH,
  SECRET_SETTING_FORMATS, SMTP_PORT, validFullAutoTtl,
} from "./field-predicates";
import { RUNTIME_SETTING_DEFINITIONS } from "./runtime-definitions";
import { hiddenNavigationPages, OPTIONAL_NAV_PAGES } from "./navigation";
export { FULL_AUTO_TTL_MINUTES, isPlatformLogoUrl, isSettingsEmail, isSensitiveKey, MASKED_VALUE } from "./field-predicates";

/*
 * A rule whose refusal has a sentence of its own names it: the message is a dictionary key and `params` fill it
 * (settingRefusal). Every other refusal reads "the value of … is not valid".
 */
const trimmed = z.string().trim();
const bool = z.enum(["true", "false"], { error: "backend.settings.mustBeBoolean" });
const optionalBool = trimmed.pipe(z.enum(["", "true", "false"], { error: "backend.settings.mustBeBoolean" }));
const choice = <const T extends readonly string[]>(values: T, error?: string) => trimmed.pipe(z.enum(values, error ? { error } : undefined));
export const fullAutoTtlMinutesSchema = z.string().refine(validFullAutoTtl).transform(Number);
const turnstile = trimmed.max(200, "backend.settings.turnstileKeyInvalid").regex(/^\S*$/, "backend.settings.turnstileKeyInvalid");
const range = (min: number, max: number) => z.number({ error: "backend.settings.mustBeNumber" })
  .refine((value) => value >= min && value <= max, { error: "backend.settings.mustBeBetween", params: { min, max } });

/** Targets separated by commas, semicolons or line breaks, Chinese ones too. The first that does not fit is named. */
function list(fits: (item: string) => boolean, reason = "backend.settings.invalidValue", name = "value") {
  return z.string().transform((value, context) => {
    const items = value.split(/[\n,;，；]+/).map((item) => item.trim()).filter(Boolean);
    const wrong = items.find((item) => !fits(item));
    if (wrong !== undefined) context.addIssue({ code: "custom", message: reason, params: { [name]: wrong } });
    return items.join(",");
  });
}

function field(defaultValue: string, schema: z.ZodType<string> = z.string()) {
  return { defaultValue, schema };
}

/** A number typed into a box, cut to a whole one. */
function integer({ defaultValue, min, max }: { defaultValue: number; min: number; max: number }, blankIsDefault = false) {
  return field(String(defaultValue), z.string()
    .transform((value) => Math.trunc(Number(value.trim() || (blankIsDefault ? defaultValue : undefined))))
    .pipe(range(min, max)).transform(String));
}

// Storage's typed config and string settings use the same providers and numeric bounds.
export const offsiteProviderSchema = z.enum(["s3", "r2", "b2", "minio"]);
export const offsiteHourSchema = z.number().int().min(OFFSITE_WINDOW_HOUR.min).max(OFFSITE_WINDOW_HOUR.max);
export const offsiteRetentionSchema = z.number().int().min(OFFSITE_RETENTION_DAYS.min).max(OFFSITE_RETENTION_DAYS.max);
/** A blank or a fraction is refused, not read as 0 or cut short. */
export const offsiteInteger = trimmed.regex(/^\d+$/, "backend.settings.mustBeNumber").transform(Number);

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
  "platform.name": field(getAppName(), trimmed.min(1, "backend.settings.platformNameRequired").max(80, "backend.settings.platformNameTooLong")),
  "platform.logo": field("", trimmed.refine(isPlatformLogoUrl, "backend.settings.logoUrlInvalid")),
  "password.minLength": integer(PASSWORD_MIN_LENGTH),
  "password.requireUppercase": field("true", bool),
  "password.requireNumber": field("true", bool),
  "password.requireSpecial": field("false", bool),
  "smtp.host": field("", trimmed),
  "smtp.port": integer(SMTP_PORT, true),
  "smtp.user": field("", trimmed),
  "smtp.from": field("", trimmed.refine((v) => !v || isSettingsEmail(v), "backend.settings.smtpFromInvalid")),
  "smtp.alertRecipients": field("", list(isSettingsEmail, "backend.settings.smtpRecipientInvalid", "email")),
  "smtp.enabled": field("false", bool),
  "smtp.requireTls": field("false", bool),
  "dashboard.layout.dragReorderEnabled": field("true", bool),
  "navigation.hiddenPages": field("", list((href) => OPTIONAL_NAV_PAGES.has(href))
    .transform((value) => hiddenNavigationPages(value).join(","))),
  "offsite.enabled": field("false", bool),
  "offsite.provider": field("s3", offsiteProviderSchema),
  "offsite.endpoint": field(""),
  "offsite.region": field("auto"),
  "offsite.bucket": field(""),
  "offsite.pathPrefix": field("vcontrolhub-backups/"),
  "offsite.dailyWindowHour": field(String(OFFSITE_WINDOW_HOUR.defaultValue), offsiteInteger.pipe(range(OFFSITE_WINDOW_HOUR.min, OFFSITE_WINDOW_HOUR.max)).transform(String)),
  "offsite.retentionDays": field(String(OFFSITE_RETENTION_DAYS.defaultValue), offsiteInteger.pipe(range(OFFSITE_RETENTION_DAYS.min, OFFSITE_RETENTION_DAYS.max)).transform(String)),
  "offsite.failureAlertRecipient": field(""),
  "offsite.compress": field("true", bool),
  "ai.ops.mode": field("recommendation", z.enum(["recommendation", "autonomous"])),
  "ai.ops.provider": field("", z.string().regex(/^[A-Za-z0-9._:-]{0,64}$/)),
  "telegram.enabled": field("false", bool),
  "telegram.chatId": field("", list((id) => /^-?\d+$|^@[A-Za-z0-9_]{4,}$/.test(id), "backend.settings.telegramChatIdInvalid")),
  "wechat.enabled": field("false", bool),
  "wechat.service": field("serverchan", z.enum(WECHAT_SERVICES)),
  "qq.enabled": field("false", bool),
  "qq.appId": field("", trimmed.regex(/^\d{0,20}$/)),
  "qq.openId": field("", list((id) => QQ_OPEN_ID_PATTERN.test(id))),
  "alerts.pushApprovals": field("false", bool),
  "security.sshEnforceHostKeyPin": field("", optionalBool),
  "rdp.webpImages": field("", optionalBool),
  // Empty means the built-in default (a form that never showed the field).
  "platform.defaultLocale": field("zh", trimmed.toLowerCase().pipe(z.enum(["", "zh", "en"], { error: "backend.settings.platformDefaultLocaleInvalid" }))),
  "platform.defaultTheme": field("dark", trimmed.toLowerCase().pipe(z.enum(["", "dark", "light"], { error: "backend.settings.platformDefaultThemeInvalid" }))),
  "security.turnstileSiteKey": field("", turnstile),
  "sync.targetAuthDefault": field("credential", choice(["credential", "one-time-key"], "backend.settings.syncTargetAuthInvalid")),
  "command.approvalPolicy": field(policyDefaults.commandApprovalPolicy, choice(["always", "high_risk", "never"])),
  "ai.commandApprovalPolicy": field(policyDefaults.aiCommandApprovalPolicy, choice(["inherit", "always", "high_risk", "never"])),
  "deploy.approvalPolicy": field(policyDefaults.deployApprovalPolicy, choice(["inherit", "always", "high_risk", "never"])),
  "command.selfReview": field(policyDefaults.commandSelfReview, choice(["platform_admins", "approvers"])),
  [MASK_OUTPUT_AT_REST_SETTING_KEY]: field("true", bool),
  "ai.maxAutomationMode": field(policyDefaults.aiMaxAutomationMode, choice(["plan", "confirm", "auto", "full_auto"])),
  "ai.maxFullAutoTtlMinutes": field(String(FULL_AUTO_TTL_MINUTES.defaultValue), fullAutoTtlMinutesSchema.transform(String)),
  "ai.fullAutoAllowCritical": field(String(policyDefaults.aiFullAutoAllowCritical), bool),
};

// Runtime fields carry their own number rule, including those outside the runtime.* namespace.
const definitions = { ...stringFields, ...RUNTIME_SETTING_DEFINITIONS };
export type SettingKey = keyof typeof definitions;
export const VALID_SETTING_KEYS = Object.keys(definitions) as SettingKey[];
export const SETTING_DEFAULTS = Object.freeze(Object.fromEntries(
  VALID_SETTING_KEYS.map((key) => [key, String(definitions[key].defaultValue)]),
)) as Readonly<Record<SettingKey, string>>;
export const SETTING_VALUE_SCHEMAS = Object.fromEntries(
  Object.entries(stringFields).map(([key, definition]) => [key, definition.schema]),
) as Record<keyof typeof stringFields, z.ZodType<string>>;

export function isValidSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(definitions, key);
}

/** A saved list can outlive a page. Omit retired entries from the form and portable exports too. */
export function readStoredSetting(key: string, value: string): string {
  return key === "navigation.hiddenPages" ? hiddenNavigationPages(value).join(",") : value;
}
