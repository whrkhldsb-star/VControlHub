export const targetGroups = ["failed", "running", "waiting", "cancelled", "completed"] as const;
type TargetGroup = (typeof targetGroups)[number];
export type CommandTargetCounts = Record<TargetGroup | "total", number>;

const groupsByStatus: Record<string, TargetGroup> = {
  FAILED: "failed", RUNNING: "running", CANCELLING: "running", APPROVED: "waiting", PENDING_APPROVAL: "waiting",
  REJECTED: "cancelled", CANCELLED: "cancelled", COMPLETED: "completed",
};

type Target = { status: string };
const targetGroup = (target: Target) => groupsByStatus[target.status] ?? "waiting";

/** Keep dispatch order within each group, with failures first in both the preview and the full results. */
export function compareTargetGroups(a: Target, b: Target) {
  return targetGroups.indexOf(targetGroup(a)) - targetGroups.indexOf(targetGroup(b));
}

export function summarizeTargets(targets: Target[]): CommandTargetCounts {
  const counts = { total: targets.length, completed: 0, failed: 0, running: 0, waiting: 0, cancelled: 0 };
  for (const target of targets) counts[targetGroup(target)] += 1;
  return counts;
}
