import { z } from "zod";
import {
	offsiteHourSchema, offsiteInteger, offsiteProviderSchema, offsiteRetentionSchema,
	SETTING_DEFAULTS, type SettingKey,
} from "./schema";

/** Persisted shape — accepts empty strings for not-yet-configured fields. */
export const OffsiteConfigSchema = z.object({
	enabled: z.boolean(),
	provider: offsiteProviderSchema,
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
	dailyWindowHour: offsiteHourSchema,
	retentionDays: offsiteRetentionSchema,
	failureAlertRecipient: z.string(),
});
export type OffsiteConfig = z.infer<typeof OffsiteConfigSchema>;

export type OffsiteConfigUpdate = Partial<OffsiteConfig>;
export type OffsiteProvider = OffsiteConfig["provider"];
export const OFFSITE_PROVIDER_VALUES = offsiteProviderSchema.options;

// The config's camelCase fields map directly to public keys. The upload-only
// offsite.compress flag belongs to the pipeline, outside this config.
export function offsiteSettingKey(field: keyof OffsiteConfig) {
	return `offsite.${field}` as const satisfies SettingKey;
}
export const OFFSITE_SETTING_KEYS = OffsiteConfigSchema.keyof().options.map(offsiteSettingKey);

const storedBoolean = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");

export function parseConfigFromMap(settings: Record<string, string>, explicit = false): OffsiteConfig {
	const value = (key: typeof OFFSITE_SETTING_KEYS[number]) => settings[key] ?? SETTING_DEFAULTS[key];
	// Older forms stored a blank for "use default". New explicit inputs must
	// be whole numbers before they can replace a policy.
	const integer = (key: "offsite.dailyWindowHour" | "offsite.retentionDays") => {
		const raw = value(key).trim();
		return offsiteInteger.safeParse(!explicit && raw === "" ? SETTING_DEFAULTS[key] : raw).data;
	};
	return OffsiteConfigSchema.parse({
		enabled: storedBoolean.safeParse(value("offsite.enabled")).data,
		provider: value("offsite.provider"),
		endpoint: value("offsite.endpoint").trim(),
		region: value("offsite.region").trim(),
		bucket: value("offsite.bucket").trim(),
		accessKeyId: value("offsite.accessKeyId").trim(),
		secretAccessKey: value("offsite.secretAccessKey").trim(),
		pathPrefix: value("offsite.pathPrefix"),
		dailyWindowHour: integer("offsite.dailyWindowHour"),
		retentionDays: integer("offsite.retentionDays"),
		failureAlertRecipient: value("offsite.failureAlertRecipient").trim(),
	});
}
