import { lockSettingBindings, readSettingValues, relatedSettingKeys, validateSettingBindings, publicOffsiteEndpoint } from "./bindings";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { checkTurnstilePair, effectiveTurnstilePair, TURNSTILE_KEYS, withTurnstileRecheck } from "./turnstile";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { prisma } from "@/lib/db";
import {
	VALID_SETTING_KEYS, SETTING_VALUE_SCHEMAS, isValidSettingKey,
	SETTING_DEFAULTS, fullAutoTtlMinutesSchema,
	isSensitiveKey,
	MASKED_VALUE,
} from "@/lib/settings/schema";
import { encrypt, decrypt, isEncrypted } from "@/lib/crypto/service";
import { isRuntimeSettingKey } from "./runtime-definitions";
import { normalizeRuntimeSettingValue } from "./runtime-values";
import { smtpTestFailureCode } from "./runtime-channel-test";
import { rememberRuntimeSettingNumber } from "./runtime-cache";
import { invalidatePlatformDefaults } from "@/lib/settings/platform-defaults";
import { invalidateCachedFlags } from "@/lib/settings/cached-flags";
import { invalidateSettingCaches } from "./cache-invalidation";
import { isTruthySetting, parseChannelTargets } from "./channel-values";
import { isRecord } from "@/lib/type-guards";

export { isValidSettingKey } from "./schema";

/* ── Safe decrypt helper ──────────────────────────────────── */
// compat(remove by 2027-06-30): empty secrets older releases stored encrypted read as unset until a migration rewrites those rows.
/**
 * What `encrypt("")` used to store for a secret left empty: salt:iv:tag with nothing after the last colon.
 * It reads back as an unset secret; otherwise it was handed out as a 75-character "password", shown on the
 * settings page as a configured "***", and sent to SMTP/Telegram/S3/Turnstile as if it were one.
 */
const LEGACY_EMPTY_SECRET = /^[^:]+:[^:]+:[^:]+:$/;

export function decodeStoredSecret(value: string): string {
	if (LEGACY_EMPTY_SECRET.test(value)) return "";
	return isEncrypted(value) ? decrypt(value) : value;
}

export function readStoredSecret(value: string): string {
	try {
		return decodeStoredSecret(value);
	} catch {
		return value;
	}
}

export type SettingUpdateMetadata = {
	updatedAt: Date | null;
	actorId: string | null;
	actorName: string | null;
};

function auditKeys(detail: unknown): string[] {
	if (!isRecord(detail) || !Array.isArray(detail.keys)) return [];
	return detail.keys.filter((key): key is string => typeof key === "string");
}

/* ── Get / Set ────────────────────────────────────────────── */
export async function getSetting(key: string): Promise<string> {
	const row = await prisma.setting.findUnique({ where: { key }, select: { key: true, value: true } });
	const raw = row?.value ?? (isValidSettingKey(key) ? SETTING_DEFAULTS[key] : "");
	return isSensitiveKey(key) ? readStoredSecret(raw) : raw;
}

/** A fresh ceiling at grant/renewal time. An invalid row or failed read must not extend a grant. */
export async function getAiMaxFullAutoTtlMinutes(): Promise<number> {
	return fullAutoTtlMinutesSchema.parse(await getSetting("ai.maxFullAutoTtlMinutes"));
}

export async function getAllSettings(): Promise<Record<string, string>> {
	const rows = await prisma.setting.findMany({ where: { key: { in: VALID_SETTING_KEYS } }, select: { key: true, value: true } });
	const result: Record<string, string> = { ...SETTING_DEFAULTS };
	for (const row of rows) {
		result[row.key] = isSensitiveKey(row.key) ? readStoredSecret(row.value) : row.value;
	}
	return result;
}

/**
 * For rows written before the updatedBy column: an audit entry names who made
 * the stored change only if it was written right after it (never before it).
 */
const AUDIT_MATCH_WINDOW_MS = 60_000;

export async function getSettingUpdateMetadata(keys: string[]): Promise<Record<string, SettingUpdateMetadata>> {
	const uniqueKeys = [...new Set(keys)];
	const result = Object.fromEntries(
		uniqueKeys.map((key) => [key, { updatedAt: null, actorId: null, actorName: null }])
	) as Record<string, SettingUpdateMetadata>;

	if (uniqueKeys.length === 0) return result;

	const [settings, auditLogs] = await Promise.all([
		prisma.setting.findMany({
			where: { key: { in: uniqueKeys } },
			select: { key: true, updatedAt: true, updatedBy: true },
			take: 500, // P2: uniqueKeys 已外部限,500 作 hard 上界
		}),
		prisma.auditLog.findMany({
			where: { action: "settings.update" },
			select: {
				actorId: true,
				createdAt: true,
				detail: true,
				actor: { select: { username: true, displayName: true } },
			},
			orderBy: { createdAt: "desc" },
			take: 100,
		}),
	]);

	for (const setting of settings) {
		result[setting.key]!.updatedAt = setting.updatedAt;
	}

	// The row names its writer. Only rows written before that column existed
	// fall back to the audit log, and only to an entry written right after
	// the stored change: an older entry belongs to an earlier change.
	const writerIds = [...new Set(settings.map((setting) => setting.updatedBy).filter((id): id is string => Boolean(id)))];
	const writers = writerIds.length > 0
		? await prisma.user.findMany({
			where: { id: { in: writerIds } },
			select: { id: true, username: true, displayName: true },
		})
		: [];
	const writerById = new Map(writers.map((user) => [user.id, user]));
	const needsAudit = new Map<string, number>();
	for (const setting of settings) {
		if (setting.updatedBy) {
			const writer = writerById.get(setting.updatedBy);
			result[setting.key] = {
				updatedAt: setting.updatedAt,
				actorId: setting.updatedBy,
				actorName: writer?.displayName || writer?.username || setting.updatedBy,
			};
		} else {
			needsAudit.set(setting.key, setting.updatedAt.getTime());
		}
	}
	const settled = new Set<string>();
	for (const log of auditLogs) {
		for (const key of auditKeys(log.detail)) {
			if (!result[key] || settled.has(key)) continue;
			const stored = needsAudit.get(key);
			if (stored === undefined) {
				// No row (never stored, or written elsewhere): the newest audit entry tells.
				if (!settings.some((setting) => setting.key === key)) {
					settled.add(key);
					result[key] = { updatedAt: log.createdAt, actorId: log.actorId, actorName: log.actor?.displayName || log.actor?.username || log.actorId || "Unknown user" };
				}
				continue;
			}
			const written = log.createdAt.getTime();
			// Entries newer than the window belong to no stored change; keep looking.
			if (written > stored + AUDIT_MATCH_WINDOW_MS) continue;
			settled.add(key);
			if (written < stored) continue; // older than the stored change: not its author
			result[key] = { updatedAt: new Date(stored), actorId: log.actorId, actorName: log.actor?.displayName || log.actor?.username || log.actorId || "Unknown user" };
		}
	}

	return result;
}

/**
 * Return all settings with sensitive values masked.
 * A stored secret (see isSensitiveKey) is replaced with '***'; an unset one
 * stays empty so the settings page does not show a secret that is not there.
 */
export async function getAllSettingsMasked(): Promise<Record<string, string>> {
	const settings = await getAllSettings();
	const masked: Record<string, string> = {};
	for (const [key, value] of Object.entries(settings)) {
		masked[key] = isSensitiveKey(key) && value !== "" ? MASKED_VALUE : value;
	}
	if (masked["offsite.endpoint"]) masked["offsite.endpoint"] = publicOffsiteEndpoint(masked["offsite.endpoint"]);
	return masked;
}

/** `actorId`: the user making the change (null for system writes). */
/** A secret is stored encrypted; an empty one is stored empty (it means "not set"). */
export function toStoredValue(key: string, value: string): string {
	return isSensitiveKey(key) && value !== "" ? encrypt(value) : value;
}

export function normalizeStoredSetting(key: string, value: string): string {
	if (!isValidSettingKey(key)) return value;
	if (isRuntimeSettingKey(key)) return normalizeRuntimeSettingValue(key, value);
	const result = SETTING_VALUE_SCHEMAS[key].safeParse(value);
	if (!result.success) throw new ValidationError(t("backend.settings.invalidValue", { key }), { field: key, reason: "backend.settings.invalidValue" });
	return result.data;
}

const AI_OPS_BINDING_SETTING_KEYS = new Set(["ai.ops.mode", "ai.ops.provider", "ai.ops.providerBinding"]);

export async function setSetting(key: string, value: string, actorId: string | null = null): Promise<void> {
	if (relatedSettingKeys([key]).size || AI_OPS_BINDING_SETTING_KEYS.has(key)) return setManySettings([{ key, value }], actorId);
	const normalizedValue = normalizeStoredSetting(key, value);
	const storedValue = toStoredValue(key, normalizedValue);
	await prisma.setting.upsert({
		where: { key },
		update: { value: storedValue, updatedBy: actorId },
		create: { key, value: storedValue, updatedBy: actorId },
	});
	rememberSaved([{ key, value: normalizedValue }]);
}

/** Keep this process's sync caches in step with what was just written. */
export function rememberSaved(entries: Array<{ key: string; value: string }>) {
	for (const { key, value } of entries) {
		if (isRuntimeSettingKey(key)) rememberRuntimeSettingNumber(key, Number(value));
	}
	if (entries.some(({ key }) => key.startsWith("platform."))) invalidatePlatformDefaults();
	if (entries.some(({ key }) => key === "security.sshEnforceHostKeyPin")) invalidateCachedFlags();
	invalidateSettingCaches(entries);
}

export async function setManySettings(
	entries: Array<{ key: string; value: string }>,
	/** The user making the change (null for system writes). */
	actorId: string | null = null,
): Promise<void> {
	const normalized = entries.map(({ key, value }) => ({ key, value: normalizeStoredSetting(key, value) }));
	const related = relatedSettingKeys(normalized.map((row) => row.key));
	const writes = new Map(normalized.map(({ key, value }) => [key, value]));
	const touchesAiOps = normalized.some((row) => AI_OPS_BINDING_SETTING_KEYS.has(row.key));
	const touchesTurnstile = TURNSTILE_KEYS.some((key) => writes.has(key));
	const storedPair = touchesTurnstile && !TURNSTILE_KEYS.every((key) => writes.has(key))
		? await readSettingValues(prisma, TURNSTILE_KEYS) : new Map<string, string>();
	const verdict = await checkTurnstilePair(effectiveTurnstilePair(storedPair, writes, readStoredSecret));
	await withTurnstileRecheck(verdict, (verify) => prisma.$transaction(async (tx) => {
		if (touchesAiOps) {
			await lockForTransaction(tx, "ai-ops-settings", "global");
		}
		if (related.size) {
			await lockSettingBindings(tx);
			const current = await readSettingValues(tx, related);
			validateSettingBindings(current, writes, readStoredSecret);
			verify(effectiveTurnstilePair(current, writes, readStoredSecret));
		}
		for (const { key, value } of normalized) {
			const stored = { value: toStoredValue(key, value), updatedBy: actorId };
			await tx.setting.upsert({ where: { key }, create: { key, ...stored }, update: stored });
		}
	}));
	rememberSaved(normalized);
}

/* ── Notification channel test ────────────────────────────── */

export type NotificationTestChannel = "smtp" | "telegram";

/** The settings each channel test reads from the page; anything else sent along is ignored. */
export const NOTIFICATION_TEST_KEYS: Record<NotificationTestChannel, readonly string[]> = {
	smtp: ["smtp.host", "smtp.port", "smtp.user", "smtp.pass", "smtp.from", "smtp.requireTls", "smtp.alertRecipients"],
	telegram: ["telegram.botToken", "telegram.chatId"],
};

/** What a test send did: who got it, who refused it and why, or why the transport failed as a whole. */
export type NotificationTestResult = {
	ok: boolean;
	delivered: string[];
	failed: Array<{ target: string; reason: string; transport?: boolean }>;
	errorCode?: ReturnType<typeof smtpTestFailureCode>;
	/** The transport's own error (SMTP login refused, host unreachable, TLS…): the reason the test failed. */
	error?: string;
};

const TEST_TARGET_LIMIT = 10;
const TEST_REASON_CHARS = 500;

function testTargets(value: string) {
	const targets = parseChannelTargets(value);
	const reason = t("backend.settings.testChannel.limit", { count: TEST_TARGET_LIMIT });
	return {
		selected: targets.slice(0, TEST_TARGET_LIMIT),
		skipped: targets.slice(TEST_TARGET_LIMIT).map(target => ({ target, reason })),
	};
}

function transportReason(error: unknown, secrets: string[]): string {
	let message = error instanceof Error ? error.message : String(error);
	// Never echo a credential back, whatever the transport put in its message.
	for (const secret of secrets) if (secret.length >= 4) message = message.split(secret).join("***");
	return message.slice(0, TEST_REASON_CHARS);
}

/**
 * Send a test message through SMTP or Telegram with the values on the settings page — saved or not — so a
 * wrong host, login, sender, bot token or chat id shows up here instead of at the first real alert. A secret
 * left masked ("***") is the stored one; for SMTP it is only sent to the server it was saved for (another host,
 * port or user needs the password typed again, as an SSH endpoint does). Nothing is stored.
 */
export async function testNotificationChannel(
	channel: NotificationTestChannel,
	values: Readonly<Record<string, string>>,
	sender: { username: string },
): Promise<NotificationTestResult> {
	const stored = await getAllSettings();
	const allowed = new Set(NOTIFICATION_TEST_KEYS[channel]);
	const pick = (key: string) => (allowed.has(key) && Object.hasOwn(values, key) ? values[key]! : stored[key] ?? "");
	const subject = t("backend.settings.testChannel.subject", { app: SETTING_DEFAULTS["platform.name"] });
	const text = t("backend.settings.testChannel.body", { user: sender.username, time: new Date().toISOString() });

	if (channel === "smtp") {
		const { sendSmtpEmail } = await import("./smtp-transport");
		const port = (value: string) => {
			const parsed = Number(value);
			return Number.isInteger(parsed) && parsed > 0 && parsed <= 65_535 ? parsed : Number(SETTING_DEFAULTS["smtp.port"]);
		};
		const host = pick("smtp.host").trim();
		const user = pick("smtp.user").trim();
		const from = pick("smtp.from").trim();
		const reusePassword = !Object.hasOwn(values, "smtp.pass") || values["smtp.pass"] === MASKED_VALUE;
		const pass = reusePassword ? stored["smtp.pass"] ?? "" : pick("smtp.pass");
		const requireTls = isTruthySetting(pick("smtp.requireTls"));
		if (reusePassword && pass) {
			const sameServer = host === (stored["smtp.host"] ?? "").trim() && port(pick("smtp.port")) === port(stored["smtp.port"] ?? "")
				&& user === (stored["smtp.user"] ?? "").trim() && requireTls === isTruthySetting(stored["smtp.requireTls"] ?? "");
			if (!sameServer) throw new ValidationError(t("backend.settings.testChannel.retypeSmtpPassword"));
		}
		if (!host) throw new ValidationError(t("backend.notification.smtpHostIsNotConfigured"));
		if (!from) throw new ValidationError(t("backend.notification.smtpSenderIsNotConfigured"));
		const { selected: recipients, skipped } = testTargets(pick("smtp.alertRecipients"));
		if (recipients.length === 0) throw new ValidationError(t("backend.settings.testChannel.noRecipients"));
		try {
			const result = await sendSmtpEmail({ to: recipients, subject, text }, {
				// A test is allowed before the channel is switched on: that is when it is most useful.
				enabled: true, host, port: port(pick("smtp.port")), user, pass, from,
				requireTls,
			});
			const failed = result.rejected.map((target) => ({ target, reason: t("backend.settings.testChannel.recipientRejected") }));
			failed.push(...skipped);
			return { ok: result.accepted.length > 0 && failed.length === 0, delivered: result.accepted, failed };
		} catch (error) {
			return { ok: false, delivered: [], failed: [], error: transportReason(error, [pass]), errorCode: smtpTestFailureCode(error) };
		}
	}

	const { sendTelegramMessage } = await import("./telegram-transport");
	const tokenValue = pick("telegram.botToken");
	const botToken = (tokenValue === MASKED_VALUE ? stored["telegram.botToken"] ?? "" : tokenValue).trim();
	const { selected: chatIds, skipped } = testTargets(pick("telegram.chatId"));
	if (!botToken) throw new ValidationError(t("backend.notification.telegramBotTokenNotConfigured"));
	if (chatIds.length === 0) throw new ValidationError(t("backend.notification.telegramChatIdNotConfigured"));
	const delivered: string[] = [];
	const failed: NotificationTestResult["failed"] = [...skipped];
	for (const chatId of chatIds) {
		try {
			await sendTelegramMessage(chatId, `${subject}\n\n${text}`, { botToken });
			delivered.push(chatId);
		} catch (error) {
			failed.push({ target: chatId, reason: transportReason(error, [botToken]), transport: true });
		}
	}
	return { ok: failed.length === 0 && delivered.length > 0, delivered, failed };
}
