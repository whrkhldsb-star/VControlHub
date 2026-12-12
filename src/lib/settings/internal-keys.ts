/** Private Setting rows are process state and must stay out of portable exports. */
export const PLATFORM_RECEIPT_PREFIX = "backup.offsiteReceipt.";

export const INTERNAL_SETTING_KEYS = ["ai.ops.providerBinding", "ai.ops.lastScheduledDay"] as const;
export const INTERNAL_SETTING_PREFIXES = [
  PLATFORM_RECEIPT_PREFIX,
  "playbook.lock.",
  "alerts.platformChannels.",
  "alerts.intent.",
  "alerts.defaultRulesSeeded",
  "alerts.scan.",
  "agent.install.",
  "quick-service.reveal.",
  "file-agent-write:",
] as const;

export function isInternalSettingKey(key: string): boolean {
  return (
    (INTERNAL_SETTING_KEYS as readonly string[]).includes(key) ||
    INTERNAL_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}
