/**
 * Multi-tenant: team-scoped data filtering utilities.
 *
 * Use `activeCustomerTeamWhere` on operational reads and writes and
 * `rawActiveCustomerScope` for their SQL equivalents.
 *
 * Rules: a customer account sees exactly its customer. A platform admin sees
 * the customer it has selected, or every live customer when none is selected
 * ("all customers"). A null teamId is quarantined legacy data, never an
 * implicit share across customers.
 *
 * Usage in a service:
 * ```ts
 * const where = { ...activeCustomerTeamWhere(session), status: "PENDING_APPROVAL" };
 * ```
 */

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError } from "@/lib/errors";

import type { SessionPayload } from "./session";
import type { Permission } from "./rbac";
import { t } from "@/lib/i18n/service-translations";
import { serverAccessWhere, type ServerAccessCapability } from "./server-access";

export type TeamSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> & {
  permissions?: Permission[];
};

/**
 * True for a platform administrator: it may see and manage every customer.
 * Used by user-directory scoping and other cross-customer surfaces.
 */
export function isGlobalTeamManager(session: Pick<TeamSession, "roles">): boolean {
  return session.roles?.includes("admin") === true;
}

/** A platform admin in "all customers" mode has no single customer selected. */
export function seesAllCustomers(session: TeamSession): boolean {
  return isGlobalTeamManager(session) && !session.currentTeamId;
}

/**
 * Selection alone includes archived customers, so only audit history uses it directly.
 */
export function teamWhere(session: TeamSession): { teamId?: string | { in: never[] }; AND?: { teamId: { in: never[] } } } {
  if (seesAllCustomers(session)) {
    return {};
  }

  // Null-team rows are quarantined; genuinely shared templates use their own
  // explicit isBuiltin/public predicate at the call site.
  if (session.currentTeamId) {
    return { teamId: session.currentTeamId };
  }

  // Some callers inspect teamId to decide whether the query is global.
  // Others supply a resource's teamId after spreading this scope. Keep the
  // empty set visible to the first group and enforced for the second.
  return { teamId: { in: [] }, AND: { teamId: { in: [] } } };
}

/** SQL equivalent of teamWhere for a tenant-owned column. */
export function rawTeamScope(session: TeamSession, column: Prisma.Sql) {
  if (seesAllCustomers(session)) return Prisma.sql`TRUE`;
  return session.currentTeamId ? Prisma.sql`${column} = ${session.currentTeamId}` : Prisma.sql`FALSE`;
}

/**
 * Rows that still belong to the live service: those of a live customer plus
 * null-team legacy rows. A deleted customer (`Team.deletedAt` set) keeps its
 * rows for ownership history, so health checks and status summaries must not
 * count or probe them. Spread into a `where` on any model with a `team` relation.
 */
export function liveCustomerRowsWhere(): Record<string, unknown> {
  return { OR: [{ teamId: null }, { team: { deletedAt: null } }] };
}

/** SQL equivalent of liveCustomerRowsWhere for internal, fleet-wide reads. */
export function rawLiveCustomerScope(teamColumn: Prisma.Sql) {
  return Prisma.sql`NOT EXISTS
    (SELECT 1 FROM teams owner WHERE owner.id = ${teamColumn} AND owner."deletedAt" IS NOT NULL)`;
}

/** Operational records with a Team relation exclude archived owners even
 * from an administrator's all-customer view. Null-owner legacy rows remain
 * visible only in that view. */
export function activeCustomerTeamWhere(session: TeamSession) {
  if (seesAllCustomers(session)) return { team: { isNot: { deletedAt: { not: null } } } };
  if (!session.currentTeamId) return teamWhere(session);
  return { teamId: session.currentTeamId, team: { deletedAt: null } };
}

/** Hold a live customer through its member/grant mutation. Archival's
 * UPDATE waits on this shared row lock (or wins before we acquire it). */
export async function lockLiveCustomer(tx: Prisma.TransactionClient, teamId: string) {
  const [team] = await tx.$queryRaw<{ id: string; name: string; slug: string; deletedAt: null }[]>`
    SELECT id, name, slug, "deletedAt" FROM teams WHERE id = ${teamId} AND "deletedAt" IS NULL FOR SHARE`;
  if (!team) throw new NotFoundError(t("backend.customer.notFound"));
  return team;
}

/** Server records are security roots (SSH, SFTP, backups and file proxy). */
export function serverTeamWhere(session: TeamSession, capability: ServerAccessCapability = "read"): Record<string, unknown> {
  const scope = activeCustomerTeamWhere(session);
  if (isGlobalTeamManager(session) || !session.currentTeamId) return scope;
  const { teamId, ...active } = scope;
  return { AND: [{ teamId }, { ...active, ...serverAccessWhere(session.userId, capability) }] };
}

/** SQL equivalent of serverTeamWhere for queries that alias the servers table as s. */
export function rawServerScope(session: TeamSession, field: "canRead" | "canConnect" | "canManage") {
  const live = rawLiveCustomerScope(Prisma.sql`s."teamId"`);
  if (seesAllCustomers(session)) return live;
  if (!session.currentTeamId) return Prisma.sql`FALSE`;
  if (isGlobalTeamManager(session)) return Prisma.sql`${live} AND s."teamId" = ${session.currentTeamId}`;
  const allowedColumn = field === "canRead" ? Prisma.sql`a."canRead"`
    : field === "canConnect" ? Prisma.sql`a."canConnect"` : Prisma.sql`a."canManage"`;
  // Match serverTeamWhere: no override inherits account access; a row narrows it.
  return Prisma.sql`${live} AND s."teamId" = ${session.currentTeamId} AND (
    NOT EXISTS (SELECT 1 FROM user_server_access a WHERE a."serverId" = s.id AND a."userId" = ${session.userId})
    OR EXISTS (SELECT 1 FROM user_server_access a WHERE a."serverId" = s.id AND a."userId" = ${session.userId} AND ${allowedColumn} = true)
  )`;
}

/** Editing, disabling or deleting a server's profile. Customer accounts may
 * change only servers their customer added; servers the platform assigned
 * stay read-only to them whatever their template grants. */
export function serverProfileTeamWhere(session: TeamSession): Record<string, unknown> {
  const scope = serverTeamWhere(session, "manage");
  return isGlobalTeamManager(session) ? scope : { AND: [scope, { origin: "CUSTOMER" }] };
}

/** SQL equivalent of serverProfileTeamWhere for queries that alias the servers table as s. */
export function rawServerProfileScope(session: TeamSession) {
  const scope = rawServerScope(session, "canManage");
  return isGlobalTeamManager(session) ? scope : Prisma.sql`${scope} AND s.origin = 'CUSTOMER'`;
}

/** Origin of a server the session adds. Administrators and system callers
 * (no roles) assign platform servers; customer accounts add their own. */
export function serverOriginData(session: Partial<Pick<TeamSession, "userId" | "roles">>) {
  const byCustomer = session.roles !== undefined && !session.roles.includes("admin");
  return { origin: byCustomer ? "CUSTOMER" : "PLATFORM", addedById: session.userId ?? null } as const;
}

/** Image uploads are private by default. A null teamId is legacy data owned by
 * its uploader, not a shared image library visible to every tenant manager. */
export function imageTeamWhere(session: TeamSession): Prisma.ImageUploadWhereInput {
  const scope = activeCustomerTeamWhere(session);
  // The batch SQL caller also checks the top-level id for an empty scope.
  return !session.currentTeamId && !seesAllCustomers(session) ? { ...scope, id: { in: [] } } : scope;
}

/** SQL predicate for tenant-owned operational rows, including archived-owner exclusion. */
export function rawActiveCustomerScope(session: TeamSession, teamColumn: Prisma.Sql) {
  return Prisma.sql`(${rawTeamScope(session, teamColumn)}) AND ${rawLiveCustomerScope(teamColumn)}`;
}

/**
 * Prisma `where` for listing users in the directory UI/API.
 *
 * - platform administrator → full directory
 * - customer account → self + the accounts of its customer
 * - account without a customer → self only (prevents global user enumeration)
 */
export function userDirectoryWhere(session: TeamSession): Record<string, unknown> {
  if (isGlobalTeamManager(session)) {
    return {};
  }
  if (session.currentTeamId) {
    return {
      OR: [
        { id: session.userId },
        { teamMembership: { is: { teamId: session.currentTeamId } } },
      ],
    };
  }
  return { id: session.userId };
}

/**
 * Ensure `userId` is visible to the actor under {@link userDirectoryWhere}.
 * Throws NotFoundError (404) for out-of-scope ids to avoid user-existence leaks.
 */
export async function assertUserInActorScope(
  session: TeamSession,
  userId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  if (isGlobalTeamManager(session)) return;
  if (userId === session.userId) return;
  if (!session.currentTeamId) {
    throw new NotFoundError(t("backend.team.userNotFound"));
  }
  const membership = await db.teamMember.findUnique({
    where: {
      teamId_userId: { teamId: session.currentTeamId, userId },
    },
    select: { userId: true },
  });
  if (!membership) {
    throw new NotFoundError(t("backend.team.userNotFound"));
  }
}

/**
 * When creating a record, use this to set the teamId on the new record.
 * Every user-created tenant record needs a selected customer: an administrator
 * in "all customers" mode must pick one first.
 */
export function teamCreateData(
  session: Pick<SessionPayload, "currentTeamId">,
): { teamId?: string } {
  if (!session.currentTeamId) {
    throw new ForbiddenError(t("backend.team.activeTeamRequired"));
  }
  return { teamId: session.currentTeamId };
}

/**
 * {@link teamCreateData} for a record about servers: a command, a deployment, a schedule. An administrator looking
 * at all customers need not select one first when the servers say whose the record is, as a share follows its storage
 * node. Servers of several customers, or of none, still need the choice.
 */
export async function teamCreateDataForServers(session: TeamSession, serverIds: readonly string[]): Promise<{ teamId?: string }> {
  if (seesAllCustomers(session) && serverIds.length) {
    const owners = await prisma.server.findMany({
      where: { id: { in: [...serverIds] }, ...serverTeamWhere(session) },
      select: { teamId: true },
      distinct: ["teamId"],
      take: 2,
    });
    if (owners.length === 1 && owners[0]!.teamId) return { teamId: owners[0]!.teamId };
  }
  return teamCreateData(session);
}
