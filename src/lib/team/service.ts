/**
 * Customers (stored as `Team` rows).
 *
 * The platform creates customers and their accounts; customers never create
 * or join other customers. A customer account belongs to exactly one customer
 * through its `TeamMember` row, which also carries its identity template.
 * Platform administrators hold no membership and select a customer, or all
 * customers, per browser session.
 *
 * Deletion sets `deletedAt` and keeps every row: the customer's data stays
 * scoped and unreachable, and restoring clears the field.
 */
import { Prisma } from "@prisma/client";

import { prisma, isUniqueViolation } from "@/lib/db";
import { NotFoundError, ValidationError } from "@/lib/errors";
import type { SessionPayload } from "@/lib/auth/session";
import { assertPlatformAdmin } from "@/lib/auth/platform-admin-guard";
import { isGlobalTeamManager, lockLiveCustomer } from "@/lib/auth/team-scope";
import { auditUserAction, writeAuditLog } from "@/lib/audit/service";
import { t } from "@/lib/i18n/service-translations";
import { tenantStorageBasePath } from "@/lib/storage/path-utils";
import { DEFAULT_IDENTITY_TEMPLATE_ID } from "@/lib/auth/identity-templates";
import { lockManagedAccount } from "@/lib/user/row-lock";
import { withAccountTransaction } from "@/lib/user/admin-invariant";

import type { CreateTeamInput, UpdateTeamInput } from "./schema";
import { revokeDepartingCreatorShareLinks } from "./share-link-exit";

export { lockLiveCustomer } from "@/lib/auth/team-scope";

async function findLiveCustomer(teamId: string, db: Prisma.TransactionClient = prisma) {
  const team = await db.team.findUnique({ where: { id: teamId }, select: { id: true, slug: true, name: true, deletedAt: true } });
  if (!team || team.deletedAt) throw new NotFoundError(t("backend.customer.notFound"));
  return team;
}

function slugifyName(name: string) {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56)
    || `customer-${Date.now().toString(36)}`;
}

const CUSTOMER_SUMMARY_SELECT = {
  id: true,
  slug: true,
  name: true,
  description: true,
  createdAt: true,
  deletedAt: true,
  _count: { select: { members: true, servers: true, storageNodes: true } },
} as const;

/**
 * Administrators: every customer with resource counts, deleted ones listed
 * separately. Customer accounts: their own customer only.
 */
export async function listTeamsForSession(session: SessionPayload) {
  if (isGlobalTeamManager(session)) {
    // Keep the existing complete-list API for both the manager and switcher,
    // but read bounded pages instead of silently returning only the first 500.
    const all: Array<Prisma.TeamGetPayload<{ select: typeof CUSTOMER_SUMMARY_SELECT }>> = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await prisma.team.findMany({
        orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 500,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: CUSTOMER_SUMMARY_SELECT,
      });
      all.push(...page);
      if (page.length < 500) break;
      cursor = page[page.length - 1]!.id;
    }
    return {
      teams: all.filter((team) => !team.deletedAt),
      deletedTeams: all.filter((team) => team.deletedAt),
      currentTeamId: session.currentTeamId,
    };
  }
  const teams = session.currentTeamId
    ? await prisma.team.findMany({
        where: { id: session.currentTeamId, deletedAt: null },
        select: { id: true, slug: true, name: true, description: true, createdAt: true },
      })
    : [];
  return { teams, deletedTeams: [], currentTeamId: session.currentTeamId };
}

/** Members of one customer with their identity templates (administrators only). */
export async function listCustomerMembers(teamId: string, session: SessionPayload) {
  assertPlatformAdmin(session);
  await findLiveCustomer(teamId);
  return prisma.teamMember.findMany({
    where: { teamId, team: { deletedAt: null } },
    orderBy: [{ joinedAt: "asc" }],
    select: {
      joinedAt: true,
      identityTemplate: { select: { id: true, name: true, isBuiltin: true } },
      user: { select: { id: true, username: true, displayName: true, status: true } },
    },
  });
}

export async function createTeam(input: CreateTeamInput, session: SessionPayload) {
  assertPlatformAdmin(session);
  const name = input.name.trim();
  const baseSlug = input.slug?.trim() || slugifyName(name);
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = attempt === 0 ? baseSlug : `${baseSlug}-${attempt + 1}`;
    try {
      const team = await prisma.$transaction(async (tx) => {
        const created = await tx.team.create({
          data: { slug, name, description: input.description?.trim() || null },
        });
        // Every customer starts with its own isolated local storage root.
        await tx.storageNode.create({
          data: {
            name: t("backend.customer.defaultStorageName", { name }),
            driver: "LOCAL",
            basePath: tenantStorageBasePath(created.id),
            isDefault: true,
            teamId: created.id,
          },
        });
        return created;
      });
      await auditUserAction(session.userId, "team.create", { teamId: team.id, slug: team.slug, name: team.name }, undefined, team.id);
      return team;
    } catch (error) {
      // An explicit slug is the administrator's choice: report the clash.
      if (isUniqueViolation(error) && !input.slug) continue;
      if (isUniqueViolation(error)) throw new ValidationError(t("backend.customer.slugTaken"));
      throw error;
    }
  }
  throw new ValidationError(t("backend.customer.slugTaken"));
}

export async function updateTeam(teamId: string, input: UpdateTeamInput, session: SessionPayload) {
  assertPlatformAdmin(session);
  const updated = await prisma.team.update({
    where: { id: teamId, deletedAt: null },
    data: {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
    },
  }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
      throw new NotFoundError(t("backend.customer.notFound"));
    }
    throw error;
  });
  await auditUserAction(session.userId, "team.update", { teamId, name: updated.name }, undefined, teamId);
  return updated;
}

/** Hide the customer and its data; members lose access until it is restored. */
export async function deleteTeam(teamId: string, session: SessionPayload) {
  assertPlatformAdmin(session);
  await withAccountTransaction(async tx => {
    const [changed] = await tx.team.updateManyAndReturn({
      where: { id: teamId, deletedAt: null }, data: { deletedAt: new Date() }, select: { slug: true, name: true },
    });
    if (!changed) throw new NotFoundError(t("backend.customer.notFound"));
    await tx.user.updateMany({ where: { currentTeamId: teamId, teamMembership: { is: null } }, data: { currentTeamId: null } });
    await writeAuditLog({
      actorType: "USER", actorId: session.userId, action: "team.delete", teamId,
      detail: { teamId, slug: changed.slug, name: changed.name },
    }, tx);
  });
  return { nextCurrentTeamId: session.currentTeamId === teamId ? null : session.currentTeamId };
}

export async function restoreTeam(teamId: string, session: SessionPayload) {
  assertPlatformAdmin(session);
  await withAccountTransaction(async tx => {
    const [team] = await tx.team.updateManyAndReturn({
      where: { id: teamId, deletedAt: { not: null } }, data: { deletedAt: null }, select: { slug: true },
    });
    if (!team) throw new NotFoundError(t("backend.customer.notFound"));
    await writeAuditLog({ actorType: "USER", actorId: session.userId, action: "team.restore", teamId, detail: { teamId, slug: team.slug } }, tx);
  });
}

/** The live customer and existing identity template a membership may point at. */
export async function resolveCustomerMembershipTarget(teamId: string, identityTemplateId?: string | null, db: Prisma.TransactionClient = prisma) {
  await lockLiveCustomer(db, teamId);
  const templateId = identityTemplateId || DEFAULT_IDENTITY_TEMPLATE_ID;
  const [template] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM identity_templates WHERE id = ${templateId} FOR KEY SHARE`;
  if (!template) throw new NotFoundError(t("backend.customer.templateNotFound"));
  return { teamId, identityTemplateId: templateId };
}

/**
 * Membership write inside the caller's transaction: moving an account out of
 * another customer drops the per-server and per-storage rows, which belonged
 * to the old customer's resources, revokes the share links it created there,
 * and the account's login preference follows.
 */
export async function applyCustomerMembership(
  tx: Prisma.TransactionClient,
  input: { teamId: string; userId: string; identityTemplateId: string },
) {
  const previous = await tx.teamMember.findUnique({ where: { userId: input.userId }, select: { teamId: true } });
  if (previous && previous.teamId !== input.teamId) {
    await tx.teamMember.delete({ where: { userId: input.userId } });
    await tx.userServerAccess.deleteMany({ where: { userId: input.userId } });
    await tx.userStorageAccess.deleteMany({ where: { userId: input.userId } });
    await revokeDepartingCreatorShareLinks(tx, input.userId, previous.teamId);
  }
  await tx.teamMember.upsert({
    where: { userId: input.userId },
    create: { teamId: input.teamId, userId: input.userId, identityTemplateId: input.identityTemplateId },
    update: { identityTemplateId: input.identityTemplateId },
  });
  await tx.user.update({ where: { id: input.userId }, data: { currentTeamId: input.teamId } });
}

/**
 * Put a customer account into a customer with an identity template. An
 * account has at most one customer, so this also moves it between customers.
 */
export async function setCustomerMembership(
  input: { teamId: string; userId: string; identityTemplateId?: string | null },
  session: SessionPayload,
) {
  assertPlatformAdmin(session);
  const member = await withAccountTransaction(async (tx) => {
    await lockManagedAccount(tx, session, input.userId, input.teamId);
    const user = await tx.user.findUnique({
      where: { id: input.userId },
      select: { id: true, roles: { select: { role: { select: { key: true } } } } },
    });
    if (!user) throw new NotFoundError(t("backend.team.userNotFound"));
    if (user.roles.some((entry) => entry.role.key === "admin")) {
      throw new ValidationError(t("backend.customer.adminHasNoCustomer"));
    }
    const target = await resolveCustomerMembershipTarget(input.teamId, input.identityTemplateId, tx);
    const member = { userId: user.id, ...target };
    await applyCustomerMembership(tx, member);
    return member;
  });
  await auditUserAction(session.userId, "team.member.set", member, undefined, member.teamId);
  return member;
}

export async function updateTeamMemberTemplate(teamId: string, userId: string, identityTemplateId: string, session: SessionPayload) {
  assertPlatformAdmin(session);
  await withAccountTransaction(async (tx) => {
    await lockManagedAccount(tx, session, userId, teamId);
    await resolveCustomerMembershipTarget(teamId, identityTemplateId, tx);
    const updated = await tx.teamMember.updateMany({ where: { teamId, userId }, data: { identityTemplateId } });
    if (updated.count === 0) throw new NotFoundError(t("backend.team.thisUserIsNotATeamMember"));
  });
  const member = { teamId, userId, identityTemplateId };
  await auditUserAction(session.userId, "team.member.set", member, undefined, teamId);
  return member;
}

export async function removeTeamMember(teamId: string, userId: string, session: SessionPayload) {
  assertPlatformAdmin(session);
  await withAccountTransaction(async (tx) => {
    await lockManagedAccount(tx, session, userId, teamId);
    const removed = await tx.teamMember.deleteMany({ where: { teamId, userId } });
    if (removed.count === 0) throw new NotFoundError(t("backend.team.thisUserIsNotATeamMember"));
    await tx.userServerAccess.deleteMany({ where: { userId } });
    await tx.userStorageAccess.deleteMany({ where: { userId } });
    await revokeDepartingCreatorShareLinks(tx, userId, teamId);
    await tx.user.update({ where: { id: userId }, data: { currentTeamId: null } });
  });
  await auditUserAction(session.userId, "team.member.remove", { teamId, userId }, undefined, teamId);
}

/** Administrators choose a customer to work in, or null for all customers. */
export async function switchCurrentTeam(teamId: string | null, session: SessionPayload) {
  assertPlatformAdmin(session);
  const team = await prisma.$transaction(async tx => {
    const selected = teamId ? await lockLiveCustomer(tx, teamId) : null;
    await tx.user.update({ where: { id: session.userId }, data: { currentTeamId: selected?.id ?? null } });
    return selected;
  });
  await auditUserAction(session.userId, "team.switch", { teamId: team?.id ?? null, slug: team?.slug ?? null }, undefined, team?.id ?? null);
  return team;
}

/**
 * The customer a create form rendered for this session writes to, with its name for display.
 * `teamId` is null for an administrator in "all customers" mode, who has to pick a customer first.
 */
export async function currentCustomerLabel(
  session: Pick<SessionPayload, "currentTeamId">,
): Promise<{ teamId: string | null; name: string | null }> {
  if (!session.currentTeamId) return { teamId: null, name: null };
  const team = await prisma.team.findUnique({ where: { id: session.currentTeamId }, select: { name: true } });
  return { teamId: session.currentTeamId, name: team?.name ?? null };
}

/** Every live customer as `{ id, name }`, read in pages: pickers must not stop at 500 (A1-06). */
export async function listLiveCustomerOptions(): Promise<Array<{ id: string; name: string }>> {
  const all: Array<{ id: string; name: string }> = [];
  let cursor: { id: string; createdAt: Date } | undefined;
  for (;;) {
    const page: Array<{ id: string; name: string; createdAt: Date }> = await prisma.team.findMany({
      where: { deletedAt: null, ...(cursor ? { OR: [
        { createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } },
      ] } : {}) },
      select: { id: true, name: true, createdAt: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 500,
    });
    all.push(...page.map(({ id, name }) => ({ id, name })));
    if (page.length < 500) break;
    cursor = page.at(-1);
  }
  return all;
}
