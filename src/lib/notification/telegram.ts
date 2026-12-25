import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isTruthySetting, parseChannelTargets as parseAlertTelegramChatIds } from "@/lib/settings/channel-values";
import { getSettings } from "@/lib/settings/service";
import { sendTelegramMessage, type TelegramDeliveryResult } from "@/lib/settings/telegram-transport";

export type TelegramConfig = {
  enabled: boolean;
  botToken: string;
  chatIds: string[];
};

export type TelegramMessageInput = {
  title: string;
  message: string;
  contextLines?: string[];
};

export type TelegramBatchDeliveryResult = {
  accepted: TelegramDeliveryResult[];
  rejected: { chatId: string; reason: string }[];
};

export function buildAlertTelegramBody(input: TelegramMessageInput): string {
  const title = input.title?.trim() ?? "";
  const message = input.message?.trim() ?? "";
  const context = (input.contextLines ?? []).filter(Boolean);
  const head =
    title && message && title !== message
      ? [title, message]
      : [title || message].filter(Boolean);
  if (context.length === 0) return head.join("\n");
  return [...head, "", ...context].join("\n");
}

/** A stored bot token that does not open is refused with an error naming telegram.botToken, never sent to Telegram. */
export async function getTelegramConfig(): Promise<TelegramConfig> {
  const settings = await getSettings(["telegram.enabled", "telegram.botToken", "telegram.chatId"]);
  return {
    enabled: isTruthySetting(settings["telegram.enabled"]),
    botToken: settings["telegram.botToken"]?.trim() ?? "",
    chatIds: parseAlertTelegramChatIds(settings["telegram.chatId"]),
  };
}

export function assertTelegramReady(config: TelegramConfig) {
  if (!config.enabled) throw new ValidationError(t("backend.notification.telegramChannelNotEnabled"));
  if (!config.botToken) throw new ValidationError(t("backend.notification.telegramBotTokenNotConfigured"));
  if (config.chatIds.length === 0) throw new ValidationError(t("backend.notification.telegramChatIdNotConfigured"));
}

export async function sendAlertTelegram(
  input: TelegramMessageInput,
): Promise<TelegramBatchDeliveryResult> {
  const config = await getTelegramConfig();
  assertTelegramReady(config);

  const text = buildAlertTelegramBody(input);
  const accepted: TelegramDeliveryResult[] = [];
  const rejected: { chatId: string; reason: string }[] = [];

  // Best-effort fan-out: each chat_id is independent. 单个 chat 失败不影响其它 chat.
  await Promise.allSettled(
    config.chatIds.map(async (chatId) => {
      try {
        const result = await sendTelegramMessage(chatId, text, { botToken: config.botToken });
        accepted.push(result);
      } catch (error) {
        rejected.push({ chatId, reason: error instanceof Error ? error.message : String(error) });
      }
    }),
  );

  return { accepted, rejected };
}
