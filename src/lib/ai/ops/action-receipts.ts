import { prisma } from "@/lib/db";
import type { AiOpsLogRecord } from "./types";

// The first receipts recorded the job in the human-readable result only.
function alertJobId(action: AiOpsLogRecord["actions"][number]) {
  if (!action.executed || action.action !== "alert.evaluate") return;
  return action.jobId ?? action.result?.match(/^Alert rule evaluation queued \(job ([^\s()]+)\)$/)?.[1];
}

export async function resolveActionReceipts(records: AiOpsLogRecord[]) {
  const actions = records.flatMap((record) => [...record.actions]);
  const jobIds = new Set<string>();
  const approvers = new Set<string>();
  for (const action of actions) {
    const id = alertJobId(action);
    if (id) jobIds.add(id);
    if ("approvedBy" in action && action.approvedBy) approvers.add(action.approvedBy);
  }
  const [jobs, users] = await Promise.all([
    jobIds.size ? prisma.job.findMany({
      where: { id: { in: [...jobIds] }, type: "alert.evaluate", teamId: null },
      select: { id: true, status: true },
    }) : [],
    approvers.size ? prisma.user.findMany({
      where: { id: { in: [...approvers] } },
      select: { id: true, username: true, displayName: true },
    }) : [],
  ]);
  const statuses = new Map(jobs.map((job) => [job.id, job.status]));
  const names = new Map(users.map((user) => [
    user.id, user.displayName ? `${user.displayName} (${user.username})` : user.username,
  ]));
  for (const action of actions) {
    const id = alertJobId(action);
    if (id) {
      action.jobId = id;
      action.jobStatus = statuses.get(id) ?? null;
    }
    if ("approvedBy" in action && action.approvedBy) action.approvedByName = names.get(action.approvedBy);
  }
}
