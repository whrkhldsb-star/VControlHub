import { serverTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";

export function findRemoteDesktopServer(id: string, session: TeamSession) {
  return prisma.server.findFirst({
    where: { AND: [{ id }, serverTeamWhere(session, "connect")] },
    select: { id: true, name: true, host: true, operatingSystem: true, enabled: true },
  });
}

export function findRdpProbeTarget(id: string, session: TeamSession) {
  return prisma.server.findFirst({
    where: { AND: [{ id, enabled: true }, serverTeamWhere(session, "read")] },
    select: { id: true, host: true, port: true, operatingSystem: true, origin: true },
  });
}
