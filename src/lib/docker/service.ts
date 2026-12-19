import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { collectOptionPages } from "@/lib/db/collect-option-pages";

/** Both Docker and Quick Services offer installations only on manageable Linux hosts. */
export function listDockerInstallTargets(session: TeamSession) {
  return listLinuxTargets(serverTeamWhere(session, "manage"));
}

export function listDockerReadTargets(session: TeamSession) {
  return listLinuxTargets({ AND: [serverTeamWhere(session), serverTeamWhere(session, "connect")] });
}

function listLinuxTargets(scope: Record<string, unknown>) {
  return collectOptionPages(page => prisma.server.findMany({
    where: { enabled: true, operatingSystem: "LINUX", ...scope },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    ...page,
    select: { id: true, name: true, host: true },
  }));
}
