/**
 * `low` reads. `medium` is ordinary work: it changes something and needs nobody's confirmation. `high` and `critical`
 * are kept for what cannot be undone, cuts off the way in or cannot be read beforehand (`irreversible-rules.ts`).
 */
export type CommandRiskLevel = "low" | "medium" | "high" | "critical";

const RISK_RANK: Record<CommandRiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

export function maxRiskLevel(...levels: Array<CommandRiskLevel | null | undefined>): CommandRiskLevel {
  let highest: CommandRiskLevel = "low";
  for (const level of levels) {
    if (level && RISK_RANK[level] > RISK_RANK[highest]) {
      highest = level;
    }
  }
  return highest;
}

export function isHighOrCriticalRisk(level: CommandRiskLevel): boolean {
  return RISK_RANK[level] >= RISK_RANK.high;
}

/**
 * The dictionary key that explains a reason code (`<level>.<cause>`). A stored request keeps the level its cause had when
 * it was filed, so the level is not part of the key.
 */
export function riskReasonKey(reason: string): string {
  return `commandsPage.riskReason.${reason.slice(reason.indexOf(".") + 1)}`;
}
