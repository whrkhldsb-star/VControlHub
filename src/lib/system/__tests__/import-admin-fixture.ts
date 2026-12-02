import { createSessionToken, verifySessionToken } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { createHash } from "node:crypto";

/** A working import target has a platform administrator outside any customer. */
export async function createImportAdmin(id: string) {
  const role = await prisma.role.upsert({ where: { key: "admin" }, update: {}, create: { key: "admin", name: "admin" } });
  return prisma.user.create({ data: {
    id, username: `admin-${createHash("sha256").update(id).digest("hex").slice(0, 24)}`, status: "ACTIVE",
    passwordHash: "$2b$10$ZAk5O217C6lIUnIMqL4ziOWPuJ5vaN..6E03YQfAsRK6QzDusx6lW", mustChangePassword: false,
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
