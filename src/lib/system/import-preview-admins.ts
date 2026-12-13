/**
 * Preview of the import's last check (assertImportHasActiveAdmin): whether at
 * least one platform administrator can still sign in once the package is in.
 *
 * A full restore carries each administrator's sealed TOTP seed and recovery
 * fingerprints. Sealed under another instance's ENCRYPTION_KEY they can never
 * be verified here, so restoring them over the only working administrator
 * locks the console. The import itself rolls back in that case; the preview
 * reports it as a blocking issue first, from the same projection importUsers
 * applies (projectImportedLogin).
 */
import { prisma } from "@/lib/db";
import type { ExportFile, ImportOptions } from "@/lib/system/config-schema";

import { projectImportedLogin, type ImportedLoginState } from "./import-executors-rbac";
import { isUsableAdministrator } from "@/lib/auth/administrator-usability";

const ADMIN_ROLE_KEY = "admin";

/**
 * `t` is the package with ids already aligned to this instance, and
 * `appliedUsers` the user rows the preview counts as created or updated
 * (previewUsers); every other account keeps its current state.
 */
export async function previewKeepsUsableAdministrator(
  t: ExportFile["tables"],
  options: ImportOptions,
  exportMode: ExportFile["exportMode"],
  appliedUsers: ReadonlySet<string>,
): Promise<boolean> {
  const existingRole = await prisma.role.findUnique({ where: { key: ADMIN_ROLE_KEY }, select: { id: true } });
  const adminRoleIds = new Set<string>(existingRole ? [existingRole.id] : []);
  // On a target without the role yet, the package creates it under its own id.
  if (!existingRole) for (const role of t.roles) if (role.key === ADMIN_ROLE_KEY) adminRoleIds.add(role.id);
  const assigned = [...new Set(t.userRoles.filter((row) => adminRoleIds.has(row.roleId)).map((row) => row.userId))];

  const accounts = await prisma.user.findMany({
    where: { OR: [{ roles: { some: { role: { key: ADMIN_ROLE_KEY } } } }, ...(assigned.length ? [{ id: { in: assigned } }] : [])] },
    select: {
      id: true, username: true, status: true, passwordHash: true, twoFactorEnabled: true, twoFactorSecret: true, twoFactorRecoveryCodes: true,
      teamMembership: { select: { teamId: true } },
    },
  });
  const incoming = new Map<string, ExportFile["tables"]["users"][number]>(options.importUsers
    ? t.users.filter((row) => appliedUsers.has(row.id)).map((row) => [row.id, row])
    : []);
  // A platform administrator holds no customer; the import refuses to give one either.
  const joining = new Set(t.teamMembers.map((row) => row.userId));

  const candidates = new Map<string, (ImportedLoginState & { customer: boolean }) | null>(
    accounts.map((account) => [account.id, { ...account, customer: Boolean(account.teamMembership) }]),
  );
  // Accounts the package itself creates with the administrator role.
  for (const id of assigned) if (!candidates.has(id) && incoming.has(id)) candidates.set(id, null);

  for (const [id, current] of candidates) {
    if (current?.customer || joining.has(id)) continue;
    const row = incoming.get(id);
    const login = row ? projectImportedLogin(row, current, exportMode) : current;
    if (login && isUsableAdministrator(login)) return true;
  }
  return false;
}
