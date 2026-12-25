/**
 * Private Setting rows: process state other components keep in the settings table. They are never public
 * settings, never exported and never imported (see `portable-keys.ts`).
 */
export const PLATFORM_RECEIPT_PREFIX = "backup.offsiteReceipt.";
export const INSTALL_REVEAL_PREFIX = "quick-service.reveal.";

export const INTERNAL_SETTING_KEYS = ["ai.ops.providerBinding", "ai.ops.lastScheduledDay"] as const;
export const INTERNAL_SETTING_PREFIXES = [
  PLATFORM_RECEIPT_PREFIX,
  "playbook.lock.",
  "alerts.platformChannels.",
  "alerts.intent.",
  "alerts.defaultRulesSeeded",
  "alerts.serviceDownRuleCreated:",
  "alerts.scan.",
  INSTALL_REVEAL_PREFIX,
  "cost.snapshot.dirty.",
] as const;

export function isInternalSettingKey(key: string): boolean {
  return (
    (INTERNAL_SETTING_KEYS as readonly string[]).includes(key) ||
    INTERNAL_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}
