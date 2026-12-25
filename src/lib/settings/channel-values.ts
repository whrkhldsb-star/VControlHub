export function isTruthySetting(value: string | undefined) {
  return ["true", "1", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

export function parseChannelTargets(value: string | undefined | null): string[] {
  return String(value ?? "")
    .split(/[\n,;，；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** The channels the settings page can send a test through, and the settings each test takes from the page. */
export const NOTIFICATION_TEST_KEYS = {
  smtp: ["smtp.host", "smtp.port", "smtp.user", "smtp.pass", "smtp.from", "smtp.requireTls", "smtp.alertRecipients"],
  telegram: ["telegram.botToken", "telegram.chatId"],
  wechat: ["wechat.service", "wechat.key"],
  qq: ["qq.appId", "qq.appSecret", "qq.openId"],
} as const satisfies Record<string, readonly string[]>;
export type NotificationTestChannel = keyof typeof NOTIFICATION_TEST_KEYS;

/** Through whom a message reaches WeChat (settings/push-transport.ts). */
export const WECHAT_SERVICES = ["serverchan", "pushplus", "wecom"] as const;
export type WeChatService = (typeof WECHAT_SERVICES)[number];

export function parseWeChatService(value: string | undefined): WeChatService {
  return WECHAT_SERVICES.find((service) => service === value) ?? "serverchan";
}

/** The key alone, from the address a push service shows for copying: `…/SCT….send`, `…/send?key=…`, `…/send/<token>`. */
export function pushKeyFrom(value: string): string {
  const text = value.trim();
  return /[?&]key=([\w-]+)/.exec(text)?.[1] ?? /^https?:\/\/[^?#\s]*\/([\w-]+)(?:\.send)?\/?(?:[?#].*)?$/.exec(text)?.[1] ?? text;
}
export const PUSH_KEY_PATTERN = /^[\w-]{8,200}$/;
export const QQ_OPEN_ID_PATTERN = /^[\w-]{16,64}$/;
