import { AI_OPS_BINDING_KEY, prepareAiOpsProviderBinding } from "@/lib/ai/ops/provider-binding";
import { assertAiOpsPlatformReader } from "@/lib/ai/ops/authorization";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { OFFSITE_SETTING_KEYS, parseConfigFromMap } from "@/lib/settings/offsite-schema";
import { apiCopy, currentCopyLocale } from "@/lib/i18n/api-copy";
import { z } from "zod";
import {
	getAllSettingsMasked,
	getSetting,
	setManySettings,
	isValidSettingKey,
} from "@/lib/settings/service";
import { SettingKey, MASKED_VALUE, fullAutoTtlMinutesSchema, isPlatformLogoUrl, isSettingsEmail, isSensitiveKey } from "@/lib/settings/schema";
import { isApprovalPolicySettingKey } from "@/lib/settings/command-policy";
import { isRuntimeSettingKey } from "@/lib/settings/runtime-definitions";
import { normalizeRuntimeSettingValue } from "@/lib/settings/runtime-values";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { auditUserAction } from "@/lib/auth/audit-log";
// The request-aware translator: translations#t answers in Chinese whenever it
// is given vars or no locale, so an English settings page got Chinese errors.
import { t } from "@/lib/i18n/service-translations";
import { ValidationError } from "@/lib/errors";
import { localizeSchemaMessage } from "@/lib/i18n/schema-copy";
import { turnstileProbeNeeded, verifyTurnstileProbe } from "@/lib/auth/turnstile";
import { TURNSTILE_SECRET_KEY_SETTING, TURNSTILE_SITE_KEY_SETTING } from "@/lib/settings/turnstile-preflight";
import { jsonResponse } from "@/lib/http/json-response";

export const dynamic = "force-dynamic";

/* ── Zod schema for PATCH body ────────────────────────────── */

const patchEntrySchema = z.object({
	key: SettingKey,
	value: z.string(),
});

/**
 * `turnstileProbeToken`: the widget token the settings page got from the Turnstile site key being saved. A new
 * or changed pair of keys is stored only once it verifies with the secret being saved (verifyTurnstileProbe).
 */
const patchBodySchema = z.object({
	reauthorizeProvider: z.boolean().optional(),
	turnstileProbeToken: z.string().max(4096).optional(),
}).catchall(z.string());

function normalizeIntegerSetting(
	key: string,
	value: string,
	label: string,
	min: number,
	max: number,
) {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) {
		throw new ValidationError(t("backend.settings.mustBeNumber", { label }));
	}
	const integer = Math.trunc(parsed);
	if (integer < min || integer > max) {
		throw new ValidationError(t("backend.settings.mustBeBetween", { label, min, max }));
	}
	return { key, value: String(integer) };
}

/** A number whose blank or fraction is refused rather than read as 0 or cut short. */
function normalizeWholeNumberSetting(key: string, value: string, label: string, min: number, max: number) {
	const text = value.trim();
	if (!/^\d+$/.test(text)) throw new ValidationError(t("backend.settings.mustBeNumber", { label }));
	return normalizeIntegerSetting(key, text, label, min, max);
}

function normalizeBooleanSetting(key: string, value: string) {
	if (value !== "true" && value !== "false") {
		throw new ValidationError(t("backend.settings.mustBeBoolean", { key }));
	}
	return { key, value };
}

function normalizeOptionalHttpUrl(key: string, value: string) {
	const trimmed = value.trim();
	if (!isPlatformLogoUrl(trimmed)) throw new ValidationError(t("backend.settings.logoUrlInvalid"));
	return { key, value: trimmed };
}

function normalizeSettingValue(key: string, value: string) {
	if (isRuntimeSettingKey(key)) {
		return { key, value: normalizeRuntimeSettingValue(key, value) };
	}
	switch (key) {
		case "platform.name": {
			const trimmed = value.trim();
			if (!trimmed) throw new ValidationError(t("backend.settings.platformNameRequired"));
			if (trimmed.length > 80) throw new ValidationError(t("backend.settings.platformNameTooLong"));
			return { key, value: trimmed };
		}
		case "platform.logo":
			return normalizeOptionalHttpUrl(key, value);
		case "session.timeout":
			return normalizeIntegerSetting(key, value, t("backend.settings.label.sessionTimeout"), 300, 2_592_000);
		case "password.minLength":
			return normalizeIntegerSetting(key, value, t("backend.settings.label.passwordMinLength"), 8, 128);
		case "password.requireUppercase":
		case "password.requireNumber":
		case "password.requireSpecial":
		case "smtp.enabled":
		case "offsite.compress":
		case "smtp.requireTls":
			return normalizeBooleanSetting(key, value);
		case "smtp.port":
			return normalizeIntegerSetting(key, value || "587", t("backend.settings.label.smtpPort"), 1, 65_535);
		case "offsite.dailyWindowHour":
			return normalizeWholeNumberSetting(key, value, t("backend.settings.label.offsiteDailyWindowHour"), 0, 23);
		case "offsite.retentionDays":
			return normalizeWholeNumberSetting(key, value, t("backend.settings.label.offsiteRetentionDays"), 1, 3650);
		case "smtp.from": {
			const trimmed = value.trim();
			if (trimmed && !isSettingsEmail(trimmed)) {
				throw new ValidationError(t("backend.settings.smtpFromInvalid"));
			}
			return { key, value: trimmed };
		}
		case "smtp.alertRecipients": {
			const recipients = value
				.split(/[\n,;，；]+/)
				.map((item) => item.trim())
				.filter(Boolean);
			const invalid = recipients.find((recipient) => !isSettingsEmail(recipient));
			if (invalid) {
				throw new ValidationError(t("backend.settings.smtpRecipientInvalid", { email: invalid }));
			}
			return { key, value: recipients.join(",") };
		}
		case "smtp.host":
		case "smtp.user":
		case "smtp.pass":
			return { key, value: value.trim() };
		case "telegram.enabled":
			return normalizeBooleanSetting(key, value);
		case "security.sshEnforceHostKeyPin":
		case "rdp.webpImages":
			// Empty keeps the environment's value in force (the stored default).
			return value.trim() === "" ? { key, value: "" } : normalizeBooleanSetting(key, value);
		case "platform.defaultLocale": {
			const trimmed = value.trim().toLowerCase();
			// Empty means the built-in default (a form that never showed the field).
			if (trimmed && trimmed !== "zh" && trimmed !== "en") throw new ValidationError(t("backend.settings.platformDefaultLocaleInvalid"));
			return { key, value: trimmed };
		}
		case "platform.defaultTheme": {
			const trimmed = value.trim().toLowerCase();
			if (trimmed && trimmed !== "dark" && trimmed !== "light") throw new ValidationError(t("backend.settings.platformDefaultThemeInvalid"));
			return { key, value: trimmed };
		}
		case "security.turnstileSiteKey":
		case "security.turnstileSecretKey": {
			const trimmed = value.trim();
			if (trimmed.length > 200 || /\s/.test(trimmed)) throw new ValidationError(t("backend.settings.turnstileKeyInvalid"));
			return { key, value: trimmed };
		}
		case "sync.targetAuthDefault": {
			const trimmed = value.trim();
			if (trimmed !== "credential" && trimmed !== "one-time-key") throw new ValidationError(t("backend.settings.syncTargetAuthInvalid"));
			return { key, value: trimmed };
		}
		case "command.approvalPolicy": {
			const trimmed = value.trim();
			if (trimmed !== "always" && trimmed !== "high_risk" && trimmed !== "never") {
				throw new ValidationError(t("backend.settings.invalidValue", { key }));
			}
			return { key, value: trimmed };
		}
		case "ai.commandApprovalPolicy":
		case "deploy.approvalPolicy": {
			const trimmed = value.trim();
			if (trimmed !== "inherit" && trimmed !== "always" && trimmed !== "high_risk" && trimmed !== "never") {
				throw new ValidationError(t("backend.settings.invalidValue", { key }));
			}
			return { key, value: trimmed };
		}
		case "command.selfReview": {
			const trimmed = value.trim();
			if (trimmed !== "platform_admins" && trimmed !== "approvers") {
				throw new ValidationError(t("backend.settings.invalidValue", { key }));
			}
			return { key, value: trimmed };
		}
		case "ai.maxAutomationMode": {
			const trimmed = value.trim();
			if (trimmed !== "plan" && trimmed !== "confirm" && trimmed !== "auto" && trimmed !== "full_auto") {
				throw new ValidationError(t("backend.settings.invalidValue", { key }));
			}
			return { key, value: trimmed };
		}
		case "ai.maxFullAutoTtlMinutes": {
			const parsed = fullAutoTtlMinutesSchema.safeParse(value);
			if (!parsed.success) throw new ValidationError(t("backend.settings.invalidValue", { key }));
			return { key, value: String(parsed.data) };
		}
		case "ai.fullAutoAllowCritical":
		case "command.maskOutputAtRest":
			return normalizeBooleanSetting(key, value);
		case "telegram.botToken":
			// Bot Token 形如 "123456:ABC-DEF..." — 拒绝空白和明显非 token 字符; 不强校验格式以兼容老 Bot API
			return { key, value: value.trim() };
		case "telegram.chatId": {
			// 允许多目标 (群/频道) 逗号/分号/换行/CJK 分隔; 每个目标必须是数字 (group 为负数) 或 "@channelusername"
			const tokens = value
				.split(/[\n,;，；]+/)
				.map((item) => item.trim())
				.filter(Boolean);
			if (tokens.length === 0) {
				throw new ValidationError(t("backend.settings.telegramChatIdRequired"));
			}
			const invalid = tokens.find((token) => !/^-?\d+$/.test(token) && !/^@[A-Za-z0-9_]{4,}$/.test(token));
			if (invalid) {
				throw new ValidationError(t("backend.settings.telegramChatIdInvalid", { value: invalid }));
			}
			return { key, value: tokens.join(",") };
		}
		default:
			return { key, value };
	}
}

/* ── GET ──────────────────────────────────────────────────── */

export async function GET(request: Request) {
	return withApiRoute(request, { permission: "user:manage", errorStatus: 500, errorMessage: apiCopy("apiCopy.server.error.dfe0c2e8") }, async () => {
		// getAllSettingsMasked already masks sensitive values (***)
		const settings = await getAllSettingsMasked();
		delete settings[AI_OPS_BINDING_KEY];
		return jsonResponse({ settings });
	});
}

/* ── PATCH ────────────────────────────────────────────────── */

export async function PATCH(request: Request) {
	return withApiRoute(request, { permission: "user:manage", rateLimit: GENERAL_WRITE_LIMIT, errorStatus: 400, errorMessage: apiCopy("apiCopy.failed.to.save.2c079972"), bodySchema: patchBodySchema }, async ({ session, body }) => {
		// 1. Validate the body is a string→string record
		const { reauthorizeProvider, turnstileProbeToken, ...settings } = body;

		// 2. Filter entries: reject keys not in whitelist, skip sentinel values, normalize supported value types.
		const entries: Array<{ key: string; value: string }> = [];
		const rejectedKeys: string[] = [];
		const validationErrors: string[] = [];
		for (const [key, value] of Object.entries(settings)) {
			if (key === AI_OPS_BINDING_KEY || !isValidSettingKey(key)) {
				rejectedKeys.push(key);
				continue;
			}
			// A secret sent back as the masked sentinel keeps its stored value.
			// Only secrets are masked, so "***" is a real value for any other key.
			if (value === MASKED_VALUE && isSensitiveKey(key)) {
				continue;
			}
			// Per-entry Zod validation (key enum + string value)
			const entryResult = patchEntrySchema.safeParse({ key, value });
			if (!entryResult.success) {
				rejectedKeys.push(key);
				continue;
			}
			if (key === "ai.ops.mode" || key === "ai.ops.provider") {
				assertAiOpsPlatformReader(session);
				if (!sessionHasPermission(session, "ai:ops:manage")) {
					rejectedKeys.push(key);
					continue;
				}
				if (key === "ai.ops.provider") {
					if (!/^[A-Za-z0-9._:-]{0,64}$/u.test(value)) rejectedKeys.push(key);
					else if (await getSetting(key) !== value || (value && reauthorizeProvider === true)) entries.push(...await prepareAiOpsProviderBinding(value, session.userId));
					continue;
				}
				if (value !== "recommendation" && value !== "autonomous") {
					rejectedKeys.push(key);
					continue;
				}
			}
			if (key === "ai.maxAutomationMode" || key === "ai.maxFullAutoTtlMinutes" || key === "ai.fullAutoAllowCritical") {
				assertAiOpsPlatformReader(session);
				if (!sessionHasPermission(session, "ai:ops:manage")) {
					rejectedKeys.push(key);
					continue;
				}
			}
			if (key === "telegram.chatId" && value.trim() === "") {
				entries.push({ key, value: "" });
				continue;
			}
			try {
				entries.push(normalizeSettingValue(key, value));
			} catch (error) {
				validationErrors.push(error instanceof Error ? error.message : `${key} ValidateFailed`);
			}
		}

		// offsite.* used to be stored unchecked; one bad endpoint or provider
		// then failed every offsite path with a ConfigError and no field named.
		const offsiteEntries = entries.filter((entry) => entry.key.startsWith("offsite."));
		if (offsiteEntries.length > 0) {
			try {
				const config = parseConfigFromMap(Object.fromEntries(offsiteEntries.map((entry) => [entry.key, entry.value])));
				for (const entry of offsiteEntries) {
					if (OFFSITE_SETTING_KEYS.some((key) => key === entry.key)) {
						entry.value = String(config[entry.key.slice(8) as keyof typeof config]);
					}
				}
			} catch (error) {
				validationErrors.push(
					error instanceof z.ZodError
						? error.issues.map((issue) => `offsite.${issue.path.join(".")}: ${localizeSchemaMessage(issue.message, currentCopyLocale() ?? "en")}`).join("; ")
						: error instanceof Error ? error.message : String(error),
				);
			}
		}

		if (rejectedKeys.length > 0 || validationErrors.length > 0) {
			return jsonResponse(
				{
					error: [
						rejectedKeys.length > 0 ? t("backend.settings.rejectedKeys", { keys: rejectedKeys.join(", ") }) : null,
						...validationErrors,
					].filter(Boolean).join("; "),
					rejectedKeys,
					details: validationErrors,
				},
				{ status: 400 }
			);
		}

		if (entries.length === 0) {
			return jsonResponse({
				success: true,
				message: t("backend.settings.noValidUpdates"),
			});
		}

		// Turning Cloudflare Turnstile on (or changing its keys) with a pair that does not belong together refuses
		// every login, the administrator's too: the page proves the pair with a live widget first.
		const turnstileWrites = new Map(entries
			.filter((entry) => entry.key === TURNSTILE_SITE_KEY_SETTING || entry.key === TURNSTILE_SECRET_KEY_SETTING)
			.map((entry) => [entry.key, entry.value]));
		if (turnstileWrites.size > 0) {
			const [siteKey, secretKey] = await Promise.all([
				getSetting(TURNSTILE_SITE_KEY_SETTING).catch(() => ""),
				getSetting(TURNSTILE_SECRET_KEY_SETTING).catch(() => ""),
			]);
			const next = {
				siteKey: turnstileWrites.get(TURNSTILE_SITE_KEY_SETTING) ?? siteKey,
				secretKey: turnstileWrites.get(TURNSTILE_SECRET_KEY_SETTING) ?? secretKey,
			};
			if (turnstileProbeNeeded({ siteKey, secretKey }, next)) {
				const verdict = await verifyTurnstileProbe(next, turnstileProbeToken);
				if (!verdict.ok) {
					return jsonResponse({
						error: verdict.reason === "missing"
							? t("backend.settings.turnstileProbeRequired")
							: verdict.reason === "unreachable"
								? t("backend.settings.turnstileProbeUnreachable")
								: t("backend.settings.turnstileProbeRejected", { codes: verdict.codes || "rejected" }),
						turnstileProbe: verdict.reason,
					}, { status: 400 });
				}
			}
		}

		const auditedChanges: Record<string, { before: string; after: string }> = {};
		for (const entry of entries) {
			if (isApprovalPolicySettingKey(entry.key) || entry.key === "ai.maxFullAutoTtlMinutes") {
				const before = await getSetting(entry.key).catch(() => "");
				if (before !== entry.value) {
					auditedChanges[entry.key] = { before, after: entry.value };
				}
			}
		}

		await setManySettings(entries, session.userId);
		await auditUserAction(session.userId, "settings.update", {
			keys: entries.map((entry) => entry.key),
			count: entries.length,
			...(Object.keys(auditedChanges).length > 0 ? { changes: auditedChanges } : {}),
		}, undefined, null);
		return jsonResponse({ success: true });
	});
}
