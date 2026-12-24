/**
 * The rules of the assistant's working modes, for the server and the page alike. Nothing behind them reads a session,
 * the database or the risk classifier, so the browser bundle may take them: the server derives an account's flags from
 * its session (execution-mode.ts), the page receives them resolved (page.tsx).
 *
 * Hierarchy: PLAN_ONLY (0) < ASSISTED (1) < AUTO (2) < FULL_AUTO (3).
 */
import type { MaxAiAutomationMode } from "@/lib/settings/command-policy";

export type AutomationMode = "PLAN_ONLY" | "ASSISTED" | "AUTO" | "FULL_AUTO";

/** Every mode, by rank. */
export const AUTOMATION_MODES: readonly AutomationMode[] = ["PLAN_ONLY", "ASSISTED", "AUTO", "FULL_AUTO"];

export const MODE_RANK: Record<AutomationMode, number> = { PLAN_ONLY: 0, ASSISTED: 1, AUTO: 2, FULL_AUTO: 3 };

/** The highest mode a ceiling setting (`ai.maxAutomationMode`, or a policy's) allows; an unknown one allows Manual. */
export function ceilingModeOf(setting: MaxAiAutomationMode): AutomationMode {
  switch (setting) {
    case "plan":
      return "PLAN_ONLY";
    case "auto":
      return "AUTO";
    case "full_auto":
      return "FULL_AUTO";
    case "confirm":
    default:
      return "ASSISTED";
  }
}

/** The highest mode an account may work in: `ai:action:full-auto` implies Auto, and both need `command:execute`. */
export function userCeilingFrom(flags: { canExecute: boolean; canAuto: boolean; canFullAuto: boolean }): AutomationMode {
  if (!flags.canExecute) return "ASSISTED";
  if (flags.canFullAuto) return "FULL_AUTO";
  if (flags.canAuto) return "AUTO";
  return "ASSISTED";
}

export type ModeDowngradeReason =
  | "expired"
  | "api_token_cap"
  | "platform_ceiling"
  | "missing_permission"
  | "stream_start_cap"
  | "target_policy_ceiling";

/**
 * The mode in effect: the requested one, lowered in this order by a Full auto window that has ended (or has no valid
 * end), an API token (Manual at most), the platform's ceiling, the account's own, the mode the answer started in and
 * the ceiling of the targets' policy. Each that lowers it is named, in that order.
 */
export function effectiveModeOf(input: {
  requested: AutomationMode;
  /** End of the Full auto window, epoch ms; null when there is none or it cannot be read. */
  expiresAtMs: number | null;
  now: number;
  platformCeiling: AutomationMode;
  userCeiling: AutomationMode;
  viaToken?: boolean;
  streamStartMode?: AutomationMode;
  targetCeiling?: AutomationMode | null;
}): { effective: AutomationMode; reasons: ModeDowngradeReason[] } {
  const reasons: ModeDowngradeReason[] = [];
  let rank = MODE_RANK[input.requested] ?? MODE_RANK.ASSISTED;
  const lower = (ceiling: AutomationMode | null | undefined, reason: ModeDowngradeReason) => {
    if (!ceiling || rank <= MODE_RANK[ceiling]) return;
    rank = MODE_RANK[ceiling];
    reasons.push(reason);
  };
  if (input.requested === "FULL_AUTO" && (input.expiresAtMs === null || input.expiresAtMs <= input.now)) {
    rank = Math.min(rank, MODE_RANK.ASSISTED);
    reasons.push("expired");
  }
  if (input.viaToken) lower("ASSISTED", "api_token_cap");
  lower(input.platformCeiling, "platform_ceiling");
  lower(input.userCeiling, "missing_permission");
  lower(input.streamStartMode, "stream_start_cap");
  lower(input.targetCeiling, "target_policy_ceiling");
  return { effective: AUTOMATION_MODES[rank] ?? "ASSISTED", reasons };
}
