/**
 * TR-042: 系统配置导入服务 — RBAC 域导入模块。
 *
 * 包含权限、角色、角色权限、用户、用户角色的导入逻辑。
 * 从 import-executors.ts 按域拆分而来。
 */

import { Prisma } from "@prisma/client";
import { isEncrypted } from "@/lib/crypto/service";
import { sealTwoFactorSecret } from "@/lib/auth/two-factor-secret";
import { canPassSecondFactor, type StoredSecondFactor } from "@/lib/auth/two-factor-usability";
import { IMPORT_RESET_PASSWORD_HASH as RESET_HASH } from "@/lib/user/admin-invariant";

import { ConflictError, ValidationError } from "@/lib/errors";
import { t as translate } from "@/lib/i18n/service-translations";
import type { ExportFile, ImportOptions } from "@/lib/system/config-schema";
import { upsertByIdWithSecondaryUnique } from "./import-executors-helpers";
import { parseDate } from "./import-executors-helpers";
import type { Tx, Counts } from "./import-executors-helpers";

// 1. Permissions
export async function importPermissions(
  tx: Tx,
  t: ExportFile["tables"],
  options: ImportOptions,
  counts: Counts,
): Promise<void> {
  await upsertByIdWithSecondaryUnique(t.permissions, options, counts, {
    listExistingIds: async (ids) =>
      new Set(
        (await tx.permission.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((e) => e.id),
      ),
    listTakenSecondaryValues: async (values) =>
      new Set(
        (await tx.permission.findMany({ where: { key: { in: values } }, select: { key: true } })).map((h) => h.key),
      ),
    secondaryValueOf: (r) => r.key,
    createManySkipDuplicates: async (rows) =>
      (
        await tx.permission.createMany({
          data: rows.map((r) => ({
            id: r.id,
            key: r.key,
            name: r.name,
            description: r.description,
          })),
          skipDuplicates: true,
        })
      ).count,
    hasSecondaryClash: async (r) =>
      Boolean(
        await tx.permission.findFirst({
          where: { key: r.key, NOT: { id: r.id } },
          select: { id: true },
        }),
      ),
    updateById: async (r) => {
      await tx.permission.update({
        where: { id: r.id },
        data: { key: r.key, name: r.name, description: r.description },
      });
    },
  });
}

// 2. Roles
export async function importRoles(
  tx: Tx,
  t: ExportFile["tables"],
  options: ImportOptions,
  counts: Counts,
): Promise<void> {
  await upsertByIdWithSecondaryUnique(t.roles, options, counts, {
    listExistingIds: async (ids) =>
      new Set(
        (await tx.role.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((e) => e.id),
      ),
    listTakenSecondaryValues: async (values) =>
      new Set(
        (await tx.role.findMany({ where: { key: { in: values } }, select: { key: true } })).map((h) => h.key),
      ),
    secondaryValueOf: (r) => r.key,
    createManySkipDuplicates: async (rows) =>
      (
        await tx.role.createMany({
          data: rows.map((r) => ({
            id: r.id,
            key: r.key,
            name: r.name,
            description: r.description,
          })),
          skipDuplicates: true,
        })
      ).count,
    hasSecondaryClash: async (r) =>
      Boolean(
        await tx.role.findFirst({
          where: { key: r.key, NOT: { id: r.id } },
          select: { id: true },
        }),
      ),
    updateById: async (r) => {
      // Renaming a role also changes every existing assignment, even when this
      // partial package contains no users or membership rows.
      if (r.key === "admin") {
        const customer = await tx.user.findFirst({
          where: { roles: { some: { roleId: r.id } }, teamMembership: { isNot: null } }, select: { id: true },
        });
        if (customer) throw new ValidationError(translate("backend.system.importAccountTypeConflict", { id: customer.id }));
      }
      await tx.role.update({
        where: { id: r.id },
        data: { key: r.key, name: r.name, description: r.description },
      });
    },
  });
}

// 3. RolePermissions (create-only junction table, no try/catch)
export async function importRolePermissions(
  tx: Tx,
  t: ExportFile["tables"],
  _options: ImportOptions,
  counts: Counts,
): Promise<void> {
  const records = t.rolePermissions;
  if (records.length === 0) return;
  const roleIds = [...new Set(records.map((r) => r.roleId))];
  const permissionIds = [...new Set(records.map((r) => r.permissionId))];
  const [roles, permissions] = await Promise.all([
    tx.role.findMany({ where: { id: { in: roleIds } }, select: { id: true } }),
    tx.permission.findMany({ where: { id: { in: permissionIds } }, select: { id: true } }),
  ]);
  const validRoleIds = new Set(roles.map((row) => row.id));
  const validPermissionIds = new Set(permissions.map((row) => row.id));
  const validRecords = records.filter(
    (row) => validRoleIds.has(row.roleId) && validPermissionIds.has(row.permissionId),
  );
  counts.skipped += records.length - validRecords.length;
  const result = await tx.rolePermission.createMany({
    data: validRecords.map((r) => ({
      roleId: r.roleId,
      permissionId: r.permissionId,
    })),
    skipDuplicates: true,
  });
  counts.created += result.count;
  counts.skipped += validRecords.length - result.count;
}

function importedFactorSeed(row: ExportFile["tables"]["users"][number]) {
  if (!row.twoFactorEnabled || !row.twoFactorSecret) return null;
  return isEncrypted(row.twoFactorSecret) ? row.twoFactorSecret : sealTwoFactorSecret(row.twoFactorSecret);
}

/** The columns that decide whether an account can sign in. */
export type ImportedLoginState = StoredSecondFactor & { status: string; passwordHash: string };

/**
 * The sign-in columns an imported user row leaves behind: what importUsers
 * writes over `current`, or creates when `current` is null. The preview uses
 * it to tell whether an administrator can still sign in after the import;
 * keep it in step with importUsers (a regression test compares the two).
 */
export function projectImportedLogin(
  r: ExportFile["tables"]["users"][number],
  current: ImportedLoginState | null,
  exportMode?: ExportFile["exportMode"],
): ImportedLoginState {
  if (!current) {
    return {
      passwordHash: r.passwordHash || RESET_HASH,
      status: (r.passwordHash && r.passwordHash !== RESET_HASH) || r.status === "DISABLED" ? r.status : "PENDING_PASSWORD_RESET",
      twoFactorEnabled: r.twoFactorEnabled && Boolean(r.twoFactorSecret),
      twoFactorSecret: importedFactorSeed(r),
      twoFactorRecoveryCodes: r.twoFactorEnabled && r.twoFactorSecret ? (r.twoFactorRecoveryCodes ?? null) : null,
    };
  }
  const needsReset = (r.passwordHash || current.passwordHash) === RESET_HASH;
  const restoresFactor = exportMode === "full" || Boolean(r.twoFactorSecret);
  const suppliesRecoveryCodes = r.twoFactorRecoveryCodes != null && r.twoFactorRecoveryCodes !== "";
  return {
    passwordHash: r.passwordHash || current.passwordHash,
    status: needsReset && r.status !== "DISABLED" ? "PENDING_PASSWORD_RESET" : r.status,
    twoFactorEnabled: restoresFactor ? r.twoFactorEnabled && Boolean(r.twoFactorSecret) : current.twoFactorEnabled,
    twoFactorSecret: restoresFactor ? importedFactorSeed(r) : current.twoFactorSecret,
    twoFactorRecoveryCodes: restoresFactor || suppliesRecoveryCodes
      ? (suppliesRecoveryCodes && (!restoresFactor || (r.twoFactorEnabled && r.twoFactorSecret)) ? r.twoFactorRecoveryCodes : null)
      : current.twoFactorRecoveryCodes,
  };
}

/**
 * An administrator who can still complete a sign-in on this instance: active,
 * with a usable password, and a second factor this instance can verify (a TOTP
 * seed or recovery code sealed under another ENCRYPTION_KEY cannot be).
 */
export function isUsableAdministrator(user: ImportedLoginState): boolean {
  return user.status === "ACTIVE" && user.passwordHash !== RESET_HASH && canPassSecondFactor(user);
}

// 4. Users (可选，条件性密码处理)
export async function importUsers(
  tx: Tx,
  t: ExportFile["tables"],
  options: ImportOptions,
  counts: Counts,
  exportMode?: ExportFile["exportMode"],
): Promise<void> {
  if (!options.importUsers) {
    counts.skipped += t.users.length;
    return;
  }
  const previous = new Map<string, { status: string; mustChangePassword: boolean; passwordHash: string }>();
  await upsertByIdWithSecondaryUnique(t.users, options, counts, {
    listExistingIds: async (ids) => {
      const users = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, mustChangePassword: true, passwordHash: true } });
      for (const user of users) previous.set(user.id, user);
      return new Set(previous.keys());
    },
    listTakenSecondaryValues: async (values) =>
      new Set(
        (await tx.user.findMany({ where: { username: { in: values } }, select: { username: true } })).map(
          (h) => h.username,
        ),
      ),
    secondaryValueOf: (r) => r.username,
    createManySkipDuplicates: async (rows) =>
      (
        await tx.user.createMany({
          data: rows.map((r) => ({
            id: r.id,
            username: r.username,
            displayName: r.displayName,
            // Full mode: restore actual hash; Standard: force password reset
            passwordHash: r.passwordHash || RESET_HASH,
            status: ((r.passwordHash && r.passwordHash !== RESET_HASH) || r.status === "DISABLED" ? r.status : "PENDING_PASSWORD_RESET") as never,
            mustChangePassword: r.passwordHash && r.passwordHash !== RESET_HASH ? r.mustChangePassword : true,
            // A new account from a standard package needs new credentials;
            // its redacted seed cannot be enrolled on the target.
            twoFactorEnabled: r.twoFactorEnabled && Boolean(r.twoFactorSecret),
            twoFactorSecret: importedFactorSeed(r),
            twoFactorRecoveryCodes: r.twoFactorEnabled && r.twoFactorSecret ? (r.twoFactorRecoveryCodes ?? undefined) as Prisma.InputJsonValue | undefined : undefined,
            preferences: r.preferences as Prisma.InputJsonValue | undefined,
          })),
          skipDuplicates: true,
        })
      ).count,
    hasSecondaryClash: async (r) =>
      Boolean(
        await tx.user.findFirst({
          where: { username: r.username, NOT: { id: r.id } },
          select: { id: true },
        }),
      ),
    updateById: async (r) => {
      const current = previous.get(r.id)!;
      const needsReset = (r.passwordHash || current.passwordHash) === RESET_HASH;
      const restricted = (r.status === "DISABLED" && current.status !== "DISABLED") || (r.mustChangePassword && !current.mustChangePassword);
      const restoresFactor = exportMode === "full" || Boolean(r.twoFactorSecret);
      const suppliesRecoveryCodes = r.twoFactorRecoveryCodes != null && r.twoFactorRecoveryCodes !== "";
      await tx.user.update({
        where: { id: r.id },
        data: {
          username: r.username,
          displayName: r.displayName,
          // In full mode, restore password hash; otherwise keep existing
          ...(r.passwordHash ? { passwordHash: r.passwordHash } : {}),
          status: (needsReset && r.status !== "DISABLED" ? "PENDING_PASSWORD_RESET" : r.status) as never,
          // A redacted restore cannot vouch for the existing password. In
          // particular, it must not unrestrict an administrator-issued temporary one.
          mustChangePassword: needsReset || r.mustChangePassword || ((!r.passwordHash || r.passwordHash === current.passwordHash) && current.mustChangePassword),
          // Full mode's null means explicitly cleared, not redacted. Old
          // packages without a mode retain their historical null semantics.
          ...(restoresFactor ? {
            twoFactorEnabled: r.twoFactorEnabled && Boolean(r.twoFactorSecret),
            twoFactorSecret: importedFactorSeed(r),
          } : {}),
          // Recovery codes belong to that enrollment. A legacy package which
          // replaces the seed but predates recovery codes must retire the old set.
          ...(restoresFactor || suppliesRecoveryCodes ? {
            twoFactorRecoveryCodes: suppliesRecoveryCodes && (!restoresFactor || (r.twoFactorEnabled && r.twoFactorSecret))
              ? r.twoFactorRecoveryCodes as Prisma.InputJsonValue : Prisma.DbNull,
          } : {}),
          // Retire sessions atomically for new restrictions and credential restores.
          ...(restricted || r.passwordHash || restoresFactor || suppliesRecoveryCodes
            ? { sessionEpoch: { increment: 1 }, apiTokens: { updateMany: { where: { revokedAt: null }, data: { revokedAt: new Date() } } } } : {}),
          // Mirror createMany: restore UI prefs / locale / layout on overwrite
          ...(r.preferences !== undefined
            ? { preferences: r.preferences as Prisma.InputJsonValue }
            : {}),
        },
      });
    },
  });
}

// 5. UserRoles (create-only junction table, FK try/catch → pre-filter FK validity)
export async function importUserRoles(
  tx: Tx,
  t: ExportFile["tables"],
  _options: ImportOptions,
  counts: Counts,
): Promise<void> {
  const records = t.userRoles;
  if (records.length === 0) return;

  // Batch existence check by composite key
  const userIds = [...new Set(records.map((r) => r.userId))];
  const existing = await tx.userRole.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, roleId: true },
  });
  const existingKeys = new Set(
    existing.map((e) => JSON.stringify([e.userId, e.roleId])),
  );
  const toCreate = records.filter(
    (r) => !existingKeys.has(JSON.stringify([r.userId, r.roleId])),
  );
  counts.skipped += records.length - toCreate.length;

  if (toCreate.length === 0) return;

  // Pre-filter FK validity (userId, roleId) — original used try/catch per record
  const createUserIds = [...new Set(toCreate.map((r) => r.userId))];
  const createRoleIds = [...new Set(toCreate.map((r) => r.roleId))];
  const validUsers = await tx.user.findMany({
    where: { id: { in: createUserIds } },
    select: { id: true, teamMembership: { select: { teamId: true } } },
  });
  const validRoles = await tx.role.findMany({
    where: { id: { in: createRoleIds } },
    select: { id: true, key: true },
  });
  const customerIds = new Set(validUsers.filter((user) => user.teamMembership).map((user) => user.id));
  const adminId = validRoles.find((role) => role.key === "admin")?.id;
  const conflict = toCreate.find((row) => row.roleId === adminId && customerIds.has(row.userId));
  if (conflict) throw new ValidationError(translate("backend.system.importAccountTypeConflict", { id: conflict.userId }));
  const validUserIds = new Set(validUsers.map((u) => u.id));
  const validRoleIds = new Set(validRoles.map((r) => r.id));
  const validToCreate = toCreate.filter(
    (r) => validUserIds.has(r.userId) && validRoleIds.has(r.roleId),
  );
  // FK 不存在 → skip
  counts.skipped += toCreate.length - validToCreate.length;

  if (validToCreate.length > 0) {
    const result = await tx.userRole.createMany({
      data: validToCreate.map((r) => ({
        userId: r.userId,
        roleId: r.roleId,
        assignedAt: parseDate(r.assignedAt, "userRoles.assignedAt"),
      })),
      skipDuplicates: true,
    });
    counts.created += result.count;
    counts.skipped += validToCreate.length - result.count;
  }
}

/** A locking read also invalidates a serializable snapshot if the previous
 * administrator-lock holder changed the selected user or role during lock acquisition.
 *
 * Runs last, inside the import transaction: a package that would leave no
 * administrator able to sign in — every one disabled, reset, or holding a
 * second factor sealed under another instance's ENCRYPTION_KEY — rolls back
 * whole, the session retirements it wrote included. */
export async function assertImportHasActiveAdmin(tx: Tx) {
  const admins = await tx.$queryRaw<Array<ImportedLoginState & { id: string }>>`
    SELECT u.id, u.status, u."passwordHash", u."twoFactorEnabled", u."twoFactorSecret", u."twoFactorRecoveryCodes"
    FROM "User" u
    JOIN "UserRole" ur ON ur."userId" = u.id
    JOIN "Role" r ON r.id = ur."roleId"
    WHERE u.status = 'ACTIVE' AND r.key = 'admin' AND u."passwordHash" <> ${RESET_HASH}
      AND (NOT u."twoFactorEnabled" OR COALESCE(u."twoFactorSecret", '') <> '')
      AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m."userId" = u.id)
    ORDER BY u."twoFactorEnabled", u.id
    FOR SHARE OF u, ur, r`;
  if (!admins.some(isUsableAdministrator)) throw new ConflictError(translate("backend.user.cannotRemoveLastAdmin"));
}
