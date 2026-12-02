/**
 * TR-007 M03: 异地备份 offsite 配置 zod schema + 加载 / 校验。
 *
 * 凭据走 `settings` (加密 at-rest by `lib/crypto/service`),
 * 不在本模块另存明文。返回的 `OffsiteConfig` 仅在内存中存在, 不持久化。
 *
 * 双 schema 设计:
 *   - `OffsiteConfigSchema`: 接受"未填"状态 (空字符串), 用于持久化层
 *   - `validateOffsiteConfigForUse`: 用于 dry-run / 上传前校验必填项
 */
import { z } from "zod";
import { isIP } from "node:net";

import { getAllSettings, setManySettings } from "@/lib/settings/service";
import { isSettingsEmail, MASKED_VALUE } from "@/lib/settings/schema";
import { normalizeEndpoint } from "./s3-client";

/* ── Schemas ─────────────────────────────────────────────── */

export const OFFSITE_PROVIDER_VALUES = ["s3", "r2", "b2", "minio"] as const;
export type OffsiteProvider = (typeof OFFSITE_PROVIDER_VALUES)[number];

const providerSchema = z.enum(OFFSITE_PROVIDER_VALUES);

/** Persisted shape — accepts empty strings for not-yet-configured fields. */
export const OffsiteConfigSchema = z.object({
	enabled: z.boolean(),
	provider: providerSchema,
	endpoint: z.string(),
	region: z.string(),
	bucket: z.string(),
	accessKeyId: z.string(),
	secretAccessKey: z.string(),
	// Empty becomes "" (allowed while disabled). Never coerce blank → "/" which
	// would make pruneOffsiteObjects list/delete the entire bucket.
	pathPrefix: z.string().transform((s) => {
		const trimmed = s.trim();
		if (!trimmed || trimmed === "/") return "";
		return trimmed.replace(/\/?$/, "/");
	}),
	dailyWindowHour: z.number().int().min(0).max(23),
	retentionDays: z.number().int().min(1).max(3650),
	failureAlertRecipient: z.string(),
});
export type OffsiteConfig = z.infer<typeof OffsiteConfigSchema>;

export const offsiteConfigUpdateApiSchema = z
	.object({
		enabled: z.boolean().optional(),
		provider: providerSchema.optional(),
		endpoint: z.string().max(2048).optional(),
		region: z.string().max(128).optional(),
		bucket: z.string().max(128).optional(),
		accessKeyId: z.string().max(256).optional(),
		secretAccessKey: z.string().max(512).optional(),
		pathPrefix: z.string().max(256).optional(),
		dailyWindowHour: z.number().int().min(0).max(23).optional(),
		retentionDays: z.number().int().min(1).max(3650).optional(),
		failureAlertRecipient: z.string().max(256).optional(),
	})
	.strict();

/** Returns a list of human-readable issues, empty list = ok. */
export function validateOffsiteConfigForUse(config: OffsiteConfig): string[] {
	const issues: string[] = [];
	if (!config.enabled) return issues; // not an issue, caller can short-circuit
	if (!config.endpoint.trim()) {
		issues.push("Endpoint not configured");
	} else {
		try {
			normalizeEndpoint(config.endpoint);
		} catch {
			issues.push("Endpoint is invalid or points to a blocked address");
		}
	}
	if (!config.region.trim()) issues.push("Region not configured");
	if (!config.bucket.trim()) {
		issues.push("Bucket not configured");
	} else if (!/^(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/i.test(config.bucket.trim()) || isIP(config.bucket.trim()) !== 0) {
		issues.push("Bucket name is invalid");
	}
	if (!config.accessKeyId.trim()) issues.push("AccessKeyId not configured");
	if (!config.secretAccessKey.trim()) issues.push("SecretAccessKey not configured");
	// Reject root/empty prefix when offsite is enabled — pathPrefix="/" lists the whole bucket.
	if (!config.pathPrefix.trim() || config.pathPrefix === "/") {
		issues.push("pathPrefix must be a non-root key prefix (e.g. vcontrolhub-backups/)");
	}
	if (config.dailyWindowHour < 0 || config.dailyWindowHour > 23) {
		issues.push("dailyWindowHour must be between 0 and 23");
	}
	if (config.retentionDays < 1) {
		issues.push("retentionDays must be >= 1");
	}
	if (
		config.failureAlertRecipient.trim() &&
		!isSettingsEmail(config.failureAlertRecipient.trim())
	) {
		issues.push("failureAlertRecipient is not a valid email address");
	}
	return issues;
}

/* ── String ↔ typed coercion helpers ─────────────────────── */

const storedBoolean = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");
const storedInteger = z.string().trim().regex(/^\d+$/).transform(Number);

/* ── Load / Save ─────────────────────────────────────────── */

export async function loadOffsiteConfig(): Promise<OffsiteConfig> {
	const settings = await getAllSettings();
	return parseConfigFromMap(settings);
}

export function parseConfigFromMap(settings: Record<string, string>, explicit = false): OffsiteConfig {
	// Older forms persisted a blank numeric field for "use default". A new
	// explicit value must be a whole number before it can replace a policy.
	const integer = (key: string, fallback: string) => {
		const raw = settings[key]?.trim();
		return storedInteger.safeParse(raw === undefined || (!explicit && raw === "") ? fallback : raw).data;
	};
	const draft = {
		enabled: storedBoolean.safeParse(settings["offsite.enabled"] ?? "false").data,
		provider: ((settings["offsite.provider"] ?? "s3") as OffsiteProvider),
		endpoint: (settings["offsite.endpoint"] ?? "").trim(),
		region: (settings["offsite.region"] ?? "auto").trim(),
		bucket: (settings["offsite.bucket"] ?? "").trim(),
		accessKeyId: (settings["offsite.accessKeyId"] ?? "").trim(),
		// Trimmed like the fields around it: a secret pasted with its line break signed every request wrongly.
		secretAccessKey: (settings["offsite.secretAccessKey"] ?? "").trim(),
		pathPrefix: (settings["offsite.pathPrefix"] ?? "vcontrolhub-backups/").trim(),
		dailyWindowHour: integer("offsite.dailyWindowHour", "3"),
		retentionDays: integer("offsite.retentionDays", "30"),
		failureAlertRecipient: (settings["offsite.failureAlertRecipient"] ?? "").trim(),
	};
	return OffsiteConfigSchema.parse(draft);
}

export const OFFSITE_SETTING_KEYS = [
	"offsite.enabled",
	"offsite.provider",
	"offsite.endpoint",
	"offsite.region",
	"offsite.bucket",
	"offsite.accessKeyId",
	"offsite.secretAccessKey",
	"offsite.pathPrefix",
	"offsite.dailyWindowHour",
	"offsite.retentionDays",
	"offsite.failureAlertRecipient",
] as const;

export type OffsiteConfigUpdate = Partial<OffsiteConfig>;

/**
 * Map OffsiteConfig field names → settings keys.
 * Must stay camelCase after the `offsite.` prefix (see VALID_SETTING_KEYS /
 * DEFAULTS). A previous kebab-case conversion wrote orphan keys such as
 * `offsite.access-key-id` that loadOffsiteConfig never reads, and bypassed
 * setManySettings encryption for secretAccessKey.
 */
const OFFSITE_FIELD_TO_SETTING_KEY: Record<keyof OffsiteConfig, (typeof OFFSITE_SETTING_KEYS)[number]> = {
	enabled: "offsite.enabled",
	provider: "offsite.provider",
	endpoint: "offsite.endpoint",
	region: "offsite.region",
	bucket: "offsite.bucket",
	accessKeyId: "offsite.accessKeyId",
	secretAccessKey: "offsite.secretAccessKey",
	pathPrefix: "offsite.pathPrefix",
	dailyWindowHour: "offsite.dailyWindowHour",
	retentionDays: "offsite.retentionDays",
	failureAlertRecipient: "offsite.failureAlertRecipient",
};

export async function saveOffsiteConfig(update: OffsiteConfigUpdate, actorId: string | null = null): Promise<OffsiteConfig> {
	// GET masks credentials as "***"; ignore masked/empty secrets on partial updates so
	// clients can round-trip non-secret fields without clobbering real keys.
	const safeUpdate: OffsiteConfigUpdate = { ...update };
	// Both credentials sent empty together means "forget them" (A4-26); one
	// empty field alone is the usual round-trip of a form that masks secrets.
	const clearingCredentials = safeUpdate.accessKeyId === "" && safeUpdate.secretAccessKey === "";
	if (
		!clearingCredentials && (
		safeUpdate.secretAccessKey === undefined ||
		safeUpdate.secretAccessKey === "" ||
		safeUpdate.secretAccessKey === MASKED_VALUE)
	) {
		delete safeUpdate.secretAccessKey;
	}
	if (
		!clearingCredentials && (
		safeUpdate.accessKeyId === undefined ||
		safeUpdate.accessKeyId === "" ||
		safeUpdate.accessKeyId === MASKED_VALUE)
	) {
		delete safeUpdate.accessKeyId;
	}
	const fields = Object.keys(safeUpdate) as Array<keyof OffsiteConfig>;
	const patch = OffsiteConfigSchema.partial().parse(safeUpdate);
	const entries = fields.flatMap((field) => patch[field] === undefined ? [] : [
		{ key: OFFSITE_FIELD_TO_SETTING_KEY[field], value: String(patch[field]).trim() },
	]);
	if (entries.length) await setManySettings(entries, actorId);
	return loadOffsiteConfig();
}
