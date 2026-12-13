/**
 * Private Setting rows: process state other components keep in the settings table. They are never public
 * settings, never exported and never imported (see `portable-keys.ts`).
 */
export const PLATFORM_RECEIPT_PREFIX = "backup.offsiteReceipt.";

export const INTERNAL_SETTING_KEYS = ["ai.ops.providerBinding", "ai.ops.lastScheduledDay"] as const;
export const INTERNAL_SETTING_PREFIXES = [
  PLATFORM_RECEIPT_PREFIX,
  "playbook.lock.",
  "alerts.platformChannels.",
  "alerts.intent.",
  "alerts.defaultRulesSeeded",
  "alerts.scan.",
  "quick-service.reveal.",
  "cost.snapshot.dirty.",
  // compat(remove by 2027-03-31): rows written before their typed tables existed, removed as they are touched.
  "agent.install.",
  "file-agent-write:",
  "backup-prune.pending.",
] as const;

export function isInternalSettingKey(key: string): boolean {
  return (
    (INTERNAL_SETTING_KEYS as readonly string[]).includes(key) ||
    INTERNAL_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}
