import { lockSettingBindings, readSettingValues, relatedSettingKeys, validateSettingBindings, publicOffsiteEndpoint } from "./bindings";
import { lockForTransaction } from "@/lib/concurrency/advisory-lock";
import { checkTurnstilePair, effectiveTurnstilePair, TURNSTILE_KEYS, withTurnstileRecheck } from "./turnstile";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { prisma } from "@/lib/db";
import {
  VALID_SETTING_KEYS, SETTING_VALUE_SCHEMAS, isValidSettingKey, readStoredSetting,
  SETTING_DEFAULTS, fullAutoTtlMinutesSchema,
  isSensitiveKey,
  MASKED_VALUE,
} from "@/lib/settings/schema";
import { encrypt } from "@/lib/crypto/service";
import { SMTP_PORT } from "./field-predicates";
import { openSettingSecret } from "./secrets";
import { settingRefusal } from "./setting-refusal";
import { isRuntimeSettingKey } from "./runtime-definitions";
import { normalizeRuntimeSettingValue } from "./runtime-values";
import { smtpTestFailureCode } from "./runtime-channel-test";
import { rememberRuntimeSettingNumber } from "./runtime-cache";
import { getPlatformName, invalidatePlatformDefaults } from "@/lib/settings/platform-defaults";
import { readPublicLogo } from "./platform-logo";
import { invalidateCachedFlags } from "@/lib/settings/cached-flags";
import { invalidateSettingCaches } from "./cache-invalidation";
import { isTruthySetting, NOTIFICATION_TEST_KEYS, parseChannelTargets, parseWeChatService, pushKeyFrom, type NotificationTestChannel } from "./channel-values";
import { isRecord } from "@/lib/type-guards";

export { isValidSettingKey } from "./schema";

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
/** A secret setting comes back opened, and one that does not open is refused: see openSettingSecret. */
export async function getSetting(key: string): Promise<string> {
  const row = await prisma.setting.findUnique({ where: { key }, select: { key: true, value: true } });
  const raw = row?.value ?? (isValidSettingKey(key) ? SETTING_DEFAULTS[key] : "");
  return isSensitiveKey(key) ? openSettingSecret(key, raw) : readStoredSetting(key, raw);
}

/** A fresh ceiling at grant/renewal time. An invalid row or failed read must not extend a grant. */
export async function getAiMaxFullAutoTtlMinutes(): Promise<number> {
  return fullAutoTtlMinutesSchema.parse(await getSetting("ai.maxFullAutoTtlMinutes"));
}

/** The stored values of `keys`, a key without a row at its default. A secret stays as stored: sealed. */
async function readStoredSettings(keys: readonly string[]): Promise<Record<string, string>> {
  const rows = await prisma.setting.findMany({ where: { key: { in: [...keys] } }, select: { key: true, value: true } });
  const stored: Record<string, string> = Object.fromEntries(keys.map((key) => [key, isValidSettingKey(key) ? SETTING_DEFAULTS[key] : ""]));
  for (const row of rows) stored[row.key] = readStoredSetting(row.key, row.value);
  return stored;
}

/**
 * The values one consumer uses, secrets among them opened. A consumer reads only its own keys, so a secret of
 * another channel that does not open never stops it.
 */
export async function getSettings(keys: readonly string[]): Promise<Record<string, string>> {
  const stored = await readStoredSettings(keys);
  return Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, isSensitiveKey(key) ? openSettingSecret(key, value) : value]));
}

/**
 * Who last changed each key. A stored row names its writer in `updatedBy` (null: a system write). A key without a
 * row was never stored or was reset, and the newest audit entry naming it tells who did that.
 */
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

  const writerIds = [...new Set(settings.map((setting) => setting.updatedBy).filter((id): id is string => Boolean(id)))];
  const writers = writerIds.length > 0
    ? await prisma.user.findMany({
      where: { id: { in: writerIds } },
      select: { id: true, username: true, displayName: true },
    })
    : [];
  const writerById = new Map(writers.map((user) => [user.id, user]));
  for (const setting of settings) {
    const writer = setting.updatedBy ? writerById.get(setting.updatedBy) : undefined;
    result[setting.key] = {
      updatedAt: setting.updatedAt,
      actorId: setting.updatedBy,
      actorName: setting.updatedBy ? writer?.displayName || writer?.username || setting.updatedBy : null,
    };
  }
  const stored = new Set(settings.map((setting) => setting.key));
  const settled = new Set<string>();
  for (const log of auditLogs) {
    for (const key of auditKeys(log.detail)) {
      if (!result[key] || stored.has(key) || settled.has(key)) continue;
      settled.add(key);
      result[key] = { updatedAt: log.createdAt, actorId: log.actorId, actorName: log.actor?.displayName || log.actor?.username || log.actorId || "Unknown user" };
    }
  }

  return result;
}

/**
 * Every public setting as the settings page and its API show it, built from the stored rows: a stored secret (see
 * isSensitiveKey) is '***' and an unset one stays empty, whatever the stored value holds. No secret is opened here,
 * so one that does not open still shows as set, and the place that uses it says why it cannot.
 */
export async function getAllSettingsMasked(): Promise<Record<string, string>> {
  const stored = await readStoredSettings(VALID_SETTING_KEYS);
  const masked = Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, isSensitiveKey(key) && value !== "" ? MASKED_VALUE : value]));
  if (masked["offsite.endpoint"]) masked["offsite.endpoint"] = publicOffsiteEndpoint(masked["offsite.endpoint"]);
  return masked;
}

/** A secret is stored encrypted; an empty one is stored empty (it means "not set"). */
export function toStoredValue(key: string, value: string): string {
  return isSensitiveKey(key) && value !== "" ? encrypt(value) : value;
}

export function normalizeStoredSetting(key: string, value: string): string {
  if (!isValidSettingKey(key)) return value;
  if (isRuntimeSettingKey(key)) return normalizeRuntimeSettingValue(key, value);
  const { data, error } = SETTING_VALUE_SCHEMAS[key].safeParse(value);
  if (data !== undefined) return data;
  // A rule with a sentence of its own names it as its message; the others leave zod's.
  const issue = error?.issues[0], sentence = issue?.message;
  throw settingRefusal(key, sentence?.startsWith("backend.settings.") ? sentence : undefined, issue?.code === "custom" ? issue.params : undefined);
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
  if (entries.some(({ key }) => key.startsWith("platform.") || key === "navigation.hiddenPages")) invalidatePlatformDefaults();
  // Start image conversion only after commit. Rendering the document and saving settings never wait on the image host.
  const logo = entries.findLast(({ key }) => key === "platform.logo");
  if (logo) void readPublicLogo(logo.value);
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
  const verdict = await checkTurnstilePair(effectiveTurnstilePair(storedPair, writes));
  await withTurnstileRecheck(verdict, (verify) => prisma.$transaction(async (tx) => {
    if (touchesAiOps) {
      await lockForTransaction(tx, "ai-ops-settings", "global");
    }
    if (related.size) {
      await lockSettingBindings(tx);
      const current = await readSettingValues(tx, related);
      validateSettingBindings(current, writes);
      verify(effectiveTurnstilePair(current, writes));
    }
    for (const { key, value } of normalized) {
      const stored = { value: toStoredValue(key, value), updatedBy: actorId };
      await tx.setting.upsert({ where: { key }, create: { key, ...stored }, update: stored });
    }
  }));
  rememberSaved(normalized);
}

/* ── Notification channel test ────────────────────────────── */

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
 * Send a test message through one channel with the values on the settings page — saved or not — so a wrong host,
 * login, sender, key or recipient shows up here instead of at the first real alert. A secret
 * left masked ("***") is the stored one, opened only for the test (one that does not open is refused, naming its
 * setting); for SMTP it is only sent to the server it was saved for (another host, port or user needs the password
 * typed again, as an SSH endpoint does). Nothing is stored.
 */
export async function testNotificationChannel(
  channel: NotificationTestChannel,
  values: Readonly<Record<string, string>>,
  sender: { username: string },
): Promise<NotificationTestResult> {
  const stored = await readStoredSettings(NOTIFICATION_TEST_KEYS[channel]);
  const allowed = new Set<string>(NOTIFICATION_TEST_KEYS[channel]);
  const pick = (key: string) => (allowed.has(key) && Object.hasOwn(values, key) ? values[key]! : stored[key] ?? "");
  // A secret typed on the page, or null when the page left it masked or did not send it: then the stored one is used.
  const typedSecret = (key: string) => (allowed.has(key) && Object.hasOwn(values, key) && values[key] !== MASKED_VALUE ? values[key]! : null);
  const subject = t("backend.settings.testChannel.subject", { app: await getPlatformName() });
  const text = t("backend.settings.testChannel.body", { user: sender.username, time: new Date().toISOString() });

  if (channel === "smtp") {
    const { sendSmtpEmail } = await import("./smtp-transport");
    const port = (value: string) => {
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed >= SMTP_PORT.min && parsed <= SMTP_PORT.max ? parsed : SMTP_PORT.defaultValue;
    };
    const host = pick("smtp.host").trim();
    const user = pick("smtp.user").trim();
    const from = pick("smtp.from").trim();
    const typedPass = typedSecret("smtp.pass");
    const storedPass = stored["smtp.pass"] ?? "";
    const requireTls = isTruthySetting(pick("smtp.requireTls"));
    if (typedPass === null && storedPass) {
      const sameServer = host === (stored["smtp.host"] ?? "").trim() && port(pick("smtp.port")) === port(stored["smtp.port"] ?? "")
        && user === (stored["smtp.user"] ?? "").trim() && requireTls === isTruthySetting(stored["smtp.requireTls"] ?? "");
      if (!sameServer) throw new ValidationError(t("backend.settings.testChannel.retypeSmtpPassword"));
    }
    const pass = typedPass ?? openSettingSecret("smtp.pass", storedPass);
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

  /** One message to each target; what a provider says against one is shown with it. */
  const deliver = async (targets: string[], secret: string, send: (target: string) => Promise<unknown>, skipped: NotificationTestResult["failed"] = [], transport = false) => {
    const delivered: string[] = [];
    const failed: NotificationTestResult["failed"] = [...skipped];
    for (const target of targets) {
      try {
        await send(target);
        delivered.push(target);
      } catch (error) {
        failed.push({ target, reason: transportReason(error, [secret]), ...(transport && { transport }) });
      }
    }
    return { ok: failed.length === 0 && delivered.length > 0, delivered, failed };
  };

  if (channel === "wechat") {
    const { sendWeChatMessage, weChatServiceName } = await import("./push-transport");
    const service = parseWeChatService(pick("wechat.service"));
    const typed = typedSecret("wechat.key");
    const saved = stored["wechat.key"] ?? "";
    // A key is only sent to the service it was saved for.
    if (typed === null && saved && service !== parseWeChatService(stored["wechat.service"])) throw new ValidationError(t("backend.settings.testChannel.retypePushKey"));
    const key = pushKeyFrom(typed ?? openSettingSecret("wechat.key", saved));
    if (!key) throw new ValidationError(t("backend.settings.wechatKeyRequired"));
    return deliver([weChatServiceName(service)], key, () => sendWeChatMessage(service, key, { title: subject, text }));
  }
  if (channel === "qq") {
    const { sendQqMessage } = await import("./push-transport");
    const bot = { appId: pick("qq.appId").trim(), appSecret: (typedSecret("qq.appSecret") ?? openSettingSecret("qq.appSecret", stored["qq.appSecret"] ?? "")).trim() };
    if (!bot.appId || !bot.appSecret) throw new ValidationError(t("backend.settings.qqBotRequired"));
    const { selected, skipped } = testTargets(pick("qq.openId"));
    if (selected.length === 0) throw new ValidationError(t("backend.settings.qqOpenIdRequired"));
    return deliver(selected, bot.appSecret, (openId) => sendQqMessage(bot, openId, { title: subject, text }), skipped);
  }

  const { sendTelegramMessage } = await import("./telegram-transport");
  const botToken = (typedSecret("telegram.botToken") ?? openSettingSecret("telegram.botToken", stored["telegram.botToken"] ?? "")).trim();
  const { selected: chatIds, skipped } = testTargets(pick("telegram.chatId"));
  if (!botToken) throw new ValidationError(t("backend.notification.telegramBotTokenNotConfigured"));
  if (chatIds.length === 0) throw new ValidationError(t("backend.notification.telegramChatIdNotConfigured"));
  return deliver(chatIds, botToken, (chatId) => sendTelegramMessage(chatId, `${subject}\n\n${text}`, { botToken }), skipped, true);
}
