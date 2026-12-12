import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { collectOptionPages } from "@/lib/server/option-pages";

/** Both Docker and Quick Services offer installations only on manageable Linux hosts. */
export function listDockerInstallTargets(session: TeamSession) {
  return collectOptionPages(page => prisma.server.findMany({
    where: { enabled: true, operatingSystem: "LINUX", ...serverTeamWhere(session, "manage") },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    ...page,
    select: { id: true, name: true, host: true },
  }));
}
