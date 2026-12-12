import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

/** Called after verification. A customer webhook can only act as an active member of its own team. */
export async function resolveSystemUserId(teamId: string | null) {
  const firstActiveUser = (where: Prisma.UserWhereInput) =>
    prisma.user.findFirst({
      where: { status: "ACTIVE", ...where },
      select: { id: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });

  if (teamId) {
    const member = await firstActiveUser({ teamMembership: { is: { teamId } } });
    return member?.id ?? null;
  }
  const adminRole = await prisma.role.findFirst({ where: { key: "admin" }, select: { id: true } });
  const admin = adminRole ? await firstActiveUser({ roles: { some: { roleId: adminRole.id } } }) : null;
  return (admin ?? await firstActiveUser({}))?.id ?? null;
}
