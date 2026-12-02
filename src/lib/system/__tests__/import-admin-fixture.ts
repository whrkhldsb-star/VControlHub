import { createSessionToken, verifySessionToken } from "@/lib/auth/session";
import { prisma } from "@/lib/db";

/** A working import target has a platform administrator outside any customer. */
export async function createImportAdmin(id: string) {
  const role = await prisma.role.upsert({ where: { key: "admin" }, update: {}, create: { key: "admin", name: "admin" } });
  return prisma.user.create({ data: {
    id, username: id, status: "ACTIVE", passwordHash: "integration-fixture", mustChangePassword: false,
    roles: { create: { roleId: role.id } },
  } });
}

/**
 * A verified session of administrator `id`, as the import route hands it to
 * executeImport. Minted from the account's current credentials on each call:
 * an earlier import may have restored them and retired older sessions.
 */
export async function importActor(id: string) {
  const { username } = await prisma.user.findUniqueOrThrow({ where: { id }, select: { username: true } });
  const cookie = await createSessionToken({ userId: id, username, roles: ["admin"], mustChangePassword: false, currentTeamId: null });
  return verifySessionToken(cookie);
}
