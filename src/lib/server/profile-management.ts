import { serverProfileTeamWhere, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";

export async function findProfileCustomer(id: string) {
  if (id.length > 64) return null;
  return prisma.team.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
}

/** Confirmation and Agent setup use the same scope as the guarded profile write. */
export function findManagedProfile(id: string, session: TeamSession) {
  return prisma.server.findFirst({
    where: { id, ...serverProfileTeamWhere(session) },
    select: { name: true, teamId: true, operatingSystem: true, managementMode: true, host: true },
  });
}

export async function disableServerProfiles(
  session: TeamSession,
  serverIds: string[],
  report: (updatedIds: string[]) => Promise<void>,
) {
  const scope = serverProfileTeamWhere(session);
  const rows = await prisma.server.findMany({
    where: { id: { in: serverIds }, enabled: true, ...scope },
    select: { id: true },
  });
  const updatedIds: string[] = [];
  let completed = false;
  try {
    for (const { id } of rows) {
      await withServerLifecycleLock(id, async () => {
        const updated = await prisma.server.updateMany({ where: { id, enabled: true, ...scope }, data: { enabled: false } });
        if (updated.count > 0) updatedIds.push(id);
      });
    }
    completed = true;
    return updatedIds.length;
  } finally {
    // Audit partial success if a later lock or update fails, and completed empty batches.
    if (completed || updatedIds.length) await report(updatedIds);
  }
}
