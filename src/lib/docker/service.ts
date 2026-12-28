import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { getScopedApprovalPolicies } from "@/lib/command/approval-policy-settings";
import { prisma } from "@/lib/db";
import { collectOptionPages } from "@/lib/db/collect-option-pages";

/** Direct Docker changes have no pending-review stage. Check again when a queued change reaches its worker. */
export async function dockerServerAllowsUnattended(serverId: string) {
  const policy = await getScopedApprovalPolicies({ serverIds: [serverId], fresh: true });
  return !policy.degraded && policy.policies.commandApprovalPolicy === "never";
}

/** Both Docker and Quick Services offer installations only on manageable Linux hosts. */
export function listDockerInstallTargets(session: TeamSession) {
  return listLinuxTargets(serverTeamWhere(session, "manage"));
}

export function listDockerReadTargets(session: TeamSession) {
  return listLinuxTargets({ AND: [serverTeamWhere(session), serverTeamWhere(session, "connect")] });
}

/**
 * Why an account without a Docker target has none, judged only by the servers it may see: none of them is an enabled
 * Linux server (more access would not help), or some are but it may not connect to them.
 */
export async function dockerTargetGap(session: TeamSession): Promise<"noLinux" | "noAccess"> {
  const visibleLinux = await prisma.server.count({ where: { enabled: true, operatingSystem: "LINUX", ...serverTeamWhere(session) } });
  return visibleLinux > 0 ? "noAccess" : "noLinux";
}

function listLinuxTargets(scope: Record<string, unknown>) {
  return collectOptionPages(page => prisma.server.findMany({
    where: { enabled: true, operatingSystem: "LINUX", ...scope },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    ...page,
    select: { id: true, name: true, host: true },
  }));
}
