/**
 * The channels that reach the platform's own recipients outside the website: mail, Telegram, WeChat and QQ. One table
 * says what each needs and how it sends, for alert rules, for what waits for a person and for the pages that say
 * whether a channel is set up.
 */
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { isTruthySetting, parseChannelTargets, parseWeChatService } from "@/lib/settings/channel-values";
import { sendQqMessage, sendWeChatMessage, weChatServiceName } from "@/lib/settings/push-transport";
import { getSettings } from "@/lib/settings/service";
import { PLATFORM_CHANNELS, type PlatformChannel } from "./channel-names";
import { sendAlertEmail } from "./email";
import { sendAlertTelegram } from "./telegram";

export type ChannelMessage = {
  title: string;
  message: string;
  contextLines?: string[];
  /** The page of the website to open. */
  path?: string;
};

/** Who got the message, and why anybody did not. A channel that is not set up throws instead. */
export type ChannelDelivery = { accepted: string[]; rejected: Array<{ target: string; reason: string }> };

/** Left out where the platform does not know its own public address. */
function linkTo(path: string | undefined): string | undefined {
  return path && config.app.baseUrl ? new URL(path, config.app.baseUrl).href : undefined;
}

const push = ({ title, message, contextLines = [], path }: ChannelMessage) => ({ title, text: [message, ...contextLines].filter(Boolean).join("\n"), link: linkTo(path) });
const letter = ({ title, message, contextLines = [], path }: ChannelMessage) => ({ title, message, contextLines: [...contextLines, linkTo(path) ?? ""].filter(Boolean) });

async function deliverEach(targets: string[], send: (target: string) => Promise<unknown>): Promise<ChannelDelivery> {
  const delivery: ChannelDelivery = { accepted: [], rejected: [] };
  // Each recipient on its own: one that cannot be reached does not keep the message from the others.
  await Promise.all(targets.map((target) => send(target).then(
    () => { delivery.accepted.push(target); },
    (error: unknown) => { delivery.rejected.push({ target, reason: error instanceof Error ? error.message : String(error) }); },
  )));
  return delivery;
}

const CHANNELS: Record<PlatformChannel, {
  enabled: string;
  /** Settings without which it cannot send. */
  needs: string[];
  send(message: ChannelMessage): Promise<ChannelDelivery>;
}> = {
  email: {
    enabled: "smtp.enabled",
    needs: ["smtp.host", "smtp.from"],
    async send(message) {
      // A session the server ends with every recipient refused still resolves: the refusals are counted, not thrown.
      const result = await sendAlertEmail(letter(message));
      return { accepted: result.accepted, rejected: result.rejected.map((target) => ({ target, reason: t("backend.settings.testChannel.recipientRejected") })) };
    },
  },
  telegram: {
    enabled: "telegram.enabled",
    needs: ["telegram.botToken", "telegram.chatId"],
    async send(message) {
      const result = await sendAlertTelegram(letter(message));
      return { accepted: result.accepted.map(({ chatId }) => chatId), rejected: result.rejected.map(({ chatId, reason }) => ({ target: chatId, reason })) };
    },
  },
  wechat: {
    enabled: "wechat.enabled",
    needs: ["wechat.key"],
    async send(message) {
      const settings = await getSettings(["wechat.enabled", "wechat.service", "wechat.key"]);
      if (!isTruthySetting(settings["wechat.enabled"])) throw new ValidationError(t("backend.notification.wechatNotEnabled"));
      const key = settings["wechat.key"]!;
      if (!key) throw new ValidationError(t("backend.settings.wechatKeyRequired"));
      const service = parseWeChatService(settings["wechat.service"]);
      return deliverEach([weChatServiceName(service)], () => sendWeChatMessage(service, key, push(message)));
    },
  },
  qq: {
    enabled: "qq.enabled",
    needs: ["qq.appId", "qq.appSecret", "qq.openId"],
    async send(message) {
      const settings = await getSettings(["qq.enabled", "qq.appId", "qq.appSecret", "qq.openId"]);
      if (!isTruthySetting(settings["qq.enabled"])) throw new ValidationError(t("backend.notification.qqNotEnabled"));
      const bot = { appId: settings["qq.appId"]!, appSecret: settings["qq.appSecret"]! };
      const people = parseChannelTargets(settings["qq.openId"]);
      if (!bot.appId || !bot.appSecret) throw new ValidationError(t("backend.settings.qqBotRequired"));
      if (people.length === 0) throw new ValidationError(t("backend.settings.qqOpenIdRequired"));
      return deliverEach(people, (openId) => sendQqMessage(bot, openId, push(message)));
    },
  },
};

export function sendToPlatformChannel(channel: PlatformChannel, message: ChannelMessage): Promise<ChannelDelivery> {
  return CHANNELS[channel].send(message);
}

/** The channels that are switched on and have all they need. Secrets are looked at, not opened. */
export async function configuredPlatformChannels(): Promise<PlatformChannel[]> {
  const keys = Object.values(CHANNELS).flatMap(({ enabled, needs }) => [enabled, ...needs]);
  const rows = await prisma.setting.findMany({ where: { key: { in: keys } }, select: { key: true, value: true } });
  const values = new Map(rows.map((row) => [row.key, String(row.value ?? "").trim()]));
  return PLATFORM_CHANNELS.filter((channel) => isTruthySetting(values.get(CHANNELS[channel].enabled)) && CHANNELS[channel].needs.every((key) => values.get(key)));
}
