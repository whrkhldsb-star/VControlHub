/**
 * The colour of a command's status and of its risk, the same on every page; the names are those of `StatusBadge`.
 * A value this list does not know is neutral.
 */
const STATUS = {
  PENDING: "warning",
  PENDING_APPROVAL: "warning",
  APPROVED: "accent",
  RUNNING: "accent",
  CANCELLING: "warning",
  COMPLETED: "success",
  FAILED: "danger",
  REJECTED: "danger",
  CANCELLED: "neutral",
} as const;

/** `medium` is ordinary work (`risk-level.ts`): it informs and does not warn. */
const RISK = { low: "success", medium: "info", high: "warning", critical: "danger" } as const;

export const commandStatusTone = (status: string) => STATUS[status as keyof typeof STATUS] ?? "neutral";

export const riskTone = (level: string) => RISK[level.toLowerCase() as keyof typeof RISK] ?? "neutral";
