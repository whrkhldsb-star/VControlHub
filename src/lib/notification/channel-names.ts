/** Where an alert rule can send its notices. Client-safe: the rule form, the API and the delivery share these lists. */
export const ALERT_CHANNELS = ["in_app", "email", "telegram", "wechat", "qq", "webhook"] as const;

/** They reach the platform's own recipients, never a customer's: only its administrators route a rule there. */
export const PLATFORM_CHANNELS = ["email", "telegram", "wechat", "qq"] as const;
export type PlatformChannel = (typeof PLATFORM_CHANNELS)[number];

export function isPlatformChannel(channel: string): channel is PlatformChannel {
  return (PLATFORM_CHANNELS as readonly string[]).includes(channel);
}
