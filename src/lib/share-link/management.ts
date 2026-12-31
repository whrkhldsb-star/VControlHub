import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { writeAuditLog } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere, seesAllCustomers, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { apiCopy, currentCopyLocale } from "@/lib/i18n/api-copy";
import { serviceT } from "@/lib/i18n/service-locale";
import { t } from "@/lib/i18n/service-translations";
import { getReadableStorageScope, pathEquals, pathStartsWith } from "@/lib/storage";
import { hashSharePassword } from "./credentials";
import { shareReceiptIds } from "./creation-receipt";
import type { InactiveShareScope } from "./policy";

/**
 * Column projection for share lists. Explicit select: `include` returned every
 * scalar column, leaking passwordHash (scrypt of a share password — offline
 * dictionary target) and tokenHash to any viewer holding share:read. Keep the
 * field list in sync with the /shares page UI.
 */
const SHARE_LINK_LIST_SELECT = {
  id: true,
  storageNodeId: true,
  path: true,
  entryType: true,
  name: true,
  expiresAt: true,
  revokedAt: true,
  accessCount: true,
  maxDownloads: true,
  permissionLevel: true,
  createdAt: true,
  updatedAt: true,
  createdBy: true,
  teamId: true,
  storageNode: { select: { id: true, name: true, driver: true } },
  creator: { select: { username: true, displayName: true } },
} as const;

type ShareListSession = { userId: string; roles: import("@/lib/auth/rbac").RoleKey[]; currentTeamId: string | null };

export const SHARE_LINK_STATUS_FILTERS = ["active", "exhausted", "expired", "revoked"] as const;
export type ShareLinkStatusFilter = (typeof SHARE_LINK_STATUS_FILTERS)[number];
export const SHARE_LINK_PAGE_SIZE = 50;
export const SHARE_LINK_MAX_PAGE_SIZE = 200;

export type ShareLinkListOptions = {
  requestId?: string;
  status?: ShareLinkStatusFilter;
  /** Matches name, path or creator. */
  q?: string;
  page?: number;
  pageSize?: number;
};

function shareLinkFilterWhere(options: ShareLinkListOptions, now: Date) {
  const clauses: Record<string, unknown>[] = [];
  if (options.status === "active" || options.status === "exhausted") {
    clauses.push({ revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] });
    const limit = prisma.shareLink.fields.maxDownloads;
    clauses.push(options.status === "exhausted"
      ? { accessCount: { gte: limit } }
      : { OR: [{ maxDownloads: null }, { accessCount: { lt: limit } }] });
  }
  if (options.status === "expired") clauses.push({ revokedAt: null, expiresAt: { lte: now } });
  if (options.status === "revoked") clauses.push({ revokedAt: { not: null } });
  const q = options.q?.trim();
  if (q) {
    // % and _ are wildcards inside contains; escaped, a search for "100%" finds "100%" and not everything.
    const contains = { contains: escapeLikeLiteral(q), mode: "insensitive" as const };
    clauses.push({
      OR: [
        { name: contains },
        { path: contains },
        { creator: { username: contains } },
        { creator: { displayName: contains } },
      ],
    });
  }
  return clauses;
}

/**
 * One page of the share catalogue with its real total, newest first (id breaks
 * ties so pages never overlap). Every share — however old — stays reachable,
 * and status/search filters run in the database before paging.
 */
export async function listShareLinkPage(session: ShareListSession, options: ShareLinkListOptions = {}) {
  const pageSize = Math.min(Math.max(Math.trunc(options.pageSize ?? SHARE_LINK_PAGE_SIZE), 1), SHARE_LINK_MAX_PAGE_SIZE);
  const page = Math.max(Math.trunc(options.page ?? 1), 1);
  const clauses: Record<string, unknown>[] = [activeCustomerTeamWhere(session), ...shareLinkFilterWhere(options, new Date())];
  if (options.requestId) clauses.push({ createdBy: session.userId, id: { in: shareReceiptIds(session, options.requestId) } });
  if (!sessionHasPermission(session, "share:manage")) {
    const readable = await getReadableStorageScope(session as TeamSession);
    if (readable) {
      const orRules: Record<string, unknown>[] = [
        ...(readable.nodesWithoutGrants.length > 0 ? [{ storageNodeId: { in: readable.nodesWithoutGrants } }] : []),
        ...readable.grantRules.map((rule) => {
          if (!rule.pathPrefix) return { storageNodeId: rule.storageNodeId };
          return {
            storageNodeId: rule.storageNodeId,
            OR: [
              { path: pathEquals(rule.pathPrefix, rule.caseInsensitive) },
              { path: pathStartsWith(`${rule.pathPrefix}/`, rule.caseInsensitive) },
            ],
          };
        }),
      ];
      clauses.push(orRules.length > 0 ? { OR: orRules } : { id: "__none__" });
    }
  }
  const where = { AND: clauses };
  const [total, shares] = await prisma.$transaction([
    prisma.shareLink.count({ where }),
    prisma.shareLink.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: SHARE_LINK_LIST_SELECT,
    }),
  ], { isolationLevel: "RepeatableRead" });
  // Whether each link has a password, for the edit dialog: asked apart, so the page's select never
  // carries the hash itself.
  const protectedIds = shares.length
    ? new Set(((await prisma.shareLink.findMany({ where: { id: { in: shares.map((share) => share.id) }, passwordHash: { not: null } }, select: { id: true } })) ?? []).map((row) => row.id))
    : new Set<string>();
  return { shares: shares.map((share) => ({ ...share, hasPassword: protectedIds.has(share.id) })), total, page, pageSize };
}

export async function revokeShareLink(
  id: string,
  userId?: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null,
) {
  // Team managers (share:manage) may revoke any share inside their team scope.
  // Non-managers must own the link (createdBy). The scope quarantines
  // null-team links to global managers so one tenant cannot revoke another
  // tenant's unassigned link (availability attack), and leaves an archived
  // customer's links as they are, as the list and the batch change do.
  const where: Record<string, unknown> = { id };
  if (session) {
    Object.assign(where, activeCustomerTeamWhere(session));
    const canManageTeam = sessionHasPermission(session, "share:manage");
    if (!canManageTeam) {
      where.createdBy = userId ?? session.userId;
    }
  } else if (userId) {
    where.createdBy = userId;
  }
  const share = await prisma.shareLink.findFirst({ where, select: { id: true } });
  if (!share) throw new NotFoundError(t("backend.shareLink.notFoundOrUnauthorized"));
  return prisma.shareLink.update({ where: { id: share.id }, data: { revokedAt: new Date() }, select: { id: true, revokedAt: true } });
}

type ShareManageSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

/**
 * The share links the caller may change: those of the customer in view (an archived customer's stay as they
 * are), and only their own unless they hold share:manage — the rule of revokeShareLink.
 */
function manageableShareWhere(session: ShareManageSession): Prisma.ShareLinkWhereInput {
  return {
    AND: [
      activeCustomerTeamWhere(session) as Prisma.ShareLinkWhereInput,
      sessionHasPermission(session, "share:manage") ? {} : { createdBy: session.userId },
    ],
  };
}

/** Still serving: not revoked and not past its expiry. */
function liveShareWhere(now: Date): Prisma.ShareLinkWhereInput {
  return { revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
}

/** Revoked, or past its expiry: a record that only remains for the list. */
function inactiveShareWhere(now: Date, scope: InactiveShareScope = "inactive"): Prisma.ShareLinkWhereInput {
  if (scope === "revoked") return { revokedAt: { not: null } };
  if (scope === "expired") return { revokedAt: null, expiresAt: { lte: now } };
  return { OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }] };
}

export type ShareLinkUpdate = {
  /** Hours from now; null: never expires. */
  expiresInHours?: number | null;
  /** null: no limit. */
  maxDownloads?: number | null;
  /** A new password; null removes it. Either ends the unlocks made with the old one. */
  password?: string | null;
  /** The name the list and the share page show; null or blank: the file's own name. */
  name?: string | null;
};

/**
 * Change an active link's expiry, download limit, password or name: the only way to change one used to
 * be to revoke it and send a new link. A preview-only link keeps having no password and no download limit,
 * and a revoked or expired one is not brought back to life here.
 */
export async function updateShareLink(id: string, session: ShareManageSession, patch: ShareLinkUpdate) {
  const now = new Date();
  const share = await prisma.shareLink.findFirst({
    where: { AND: [{ id }, manageableShareWhere(session)] },
    select: { id: true, revokedAt: true, expiresAt: true, permissionLevel: true, name: true, path: true },
  });
  if (!share) throw new NotFoundError(t("backend.shareLink.notFoundOrUnauthorized"));
  if (share.revokedAt || (share.expiresAt && share.expiresAt.getTime() <= now.getTime())) {
    throw new ValidationError(apiCopy("apiCopy.share.editInactive"));
  }
  if (typeof patch.password === "string" && !patch.password.trim()) throw new ValidationError(t("backend.shareLink.passwordRequired"));
  if (share.permissionLevel === "preview" && (typeof patch.password === "string" || (patch.maxDownloads ?? null) !== null)) {
    throw new ValidationError((await serviceT())("api.share.previewPolicyConflict"));
  }
  const data: Prisma.ShareLinkUpdateManyMutationInput = {};
  if (patch.expiresInHours !== undefined) {
    data.expiresAt = patch.expiresInHours === null ? null : new Date(now.getTime() + patch.expiresInHours * 60 * 60 * 1000);
  }
  if (patch.maxDownloads !== undefined) data.maxDownloads = patch.maxDownloads;
  if (patch.password !== undefined) data.passwordHash = patch.password === null ? null : await hashSharePassword(patch.password);
  if (patch.name !== undefined) data.name = patch.name?.trim() || share.path.split("/").filter(Boolean).pop() || share.path;
  // Written only while the link is still live: a revocation or an expiry that came first stands.
  const claimed = await prisma.shareLink.updateMany({ where: { AND: [{ id: share.id }, liveShareWhere(new Date())] }, data });
  if (claimed.count === 0) throw new ConflictError(apiCopy("apiCopy.share.editInactive"));
  const updated = await prisma.shareLink.findUniqueOrThrow({ where: { id: share.id }, select: { ...SHARE_LINK_LIST_SELECT, passwordHash: true } });
  const { passwordHash, ...safe } = updated;
  return { ...safe, hasPassword: Boolean(passwordHash) };
}

/**
 * Remove the record of a revoked or expired link, with its access log. Revoked and expired links
 * could only pile up in the list. An active link is revoked first: its token may still be in use.
 */
export async function deleteShareLink(id: string, session: ShareManageSession) {
  const removed = await prisma.shareLink.deleteMany({
    where: { AND: [{ id }, manageableShareWhere(session), inactiveShareWhere(new Date())] },
  });
  if (removed.count > 0) return { id, deleted: true as const };
  const exists = await prisma.shareLink.findFirst({ where: { AND: [{ id }, manageableShareWhere(session)] }, select: { id: true } });
  if (exists) throw new ValidationError(apiCopy("apiCopy.share.deleteActive"));
  throw new NotFoundError(t("backend.shareLink.notFoundOrUnauthorized"));
}

/** How many links one clean-up removes per statement. */
const SHARE_PURGE_BATCH = 500;

type PurgeConsent = { revision: string; allCustomers: boolean };
const purgeChanged = () => new ConflictError(t("sharesPage.purge.changed", currentCopyLocale() ?? "en"));

async function inspectPurge(tx: Prisma.TransactionClient, session: ShareManageSession, scope: InactiveShareScope, now: Date, consent?: PurgeConsent) {
  const where = { AND: [manageableShareWhere(session), inactiveShareWhere(now, scope)] };
  const allCustomers = seesAllCustomers(session);
  const teamId = session.currentTeamId;
  const hash = createHash("sha256");
  const add = (...fields: (string | boolean | null)[]) => hash.update(JSON.stringify(fields) + "\n");
  add(scope, session.userId, teamId, allCustomers);
  let links = 0, logs = 0;
  const owners = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const rows = await tx.shareAccessLog.findMany({ where: { shareLink: where, ...(after && { id: { gt: after } }) },
      select: { id: true, shareLinkId: true }, orderBy: { id: "asc" }, take: SHARE_PURGE_BATCH });
    for (const row of rows) add("log", row.id, row.shareLinkId);
    logs += rows.length;
    if (rows.length < SHARE_PURGE_BATCH) break;
    after = rows.at(-1)!.id;
  }
  after = undefined;
  for (;;) {
    const rows: { id: string; teamId: string | null }[] = await tx.shareLink.findMany({ where: { AND: [where, ...(after ? [{ id: { gt: after } }] : [])] },
      select: { id: true, teamId: true }, orderBy: { id: "asc" }, take: SHARE_PURGE_BATCH });
    const groups = new Map<string | null, string[]>();
    for (const row of rows) {
      add("link", row.id, row.teamId);
      if (row.teamId !== null) owners.add(row.teamId);
      if (!groups.has(row.teamId)) groups.set(row.teamId, []);
      groups.get(row.teamId)!.push(row.id);
    }
    links += rows.length;
    // All changes, including the audit, roll back if even the last row differs from the preview.
    if (consent && rows.length) {
      const removed = await tx.shareLink.deleteMany({ where: { AND: [where, { id: { in: rows.map(row => row.id) } }] } });
      if (removed.count !== rows.length) throw purgeChanged();
      for (const [owner, ids] of groups) await writeAuditLog({ actorType: "USER", actorId: session.userId, teamId: owner,
        action: "share-link.purge", detail: { scope, allCustomers, deleted: ids.length, shareIds: ids.slice(0, 16) } }, tx);
    }
    if (rows.length < SHARE_PURGE_BATCH) break;
    after = rows.at(-1)!.id;
  }
  const revision = hash.digest("hex");
  if (consent && (revision !== consent.revision || (allCustomers && !consent.allCustomers))) throw purgeChanged();
  const team = teamId ? await tx.team.findFirst({ where: { id: teamId, deletedAt: null }, select: { name: true } }) : null;
  return { links, logs, customers: owners.size, teamId, teamName: team?.name ?? null, allCustomers, revision };
}

export function previewInactiveSharePurge(session: ShareManageSession, scope: InactiveShareScope) {
  return prisma.$transaction(tx => inspectPurge(tx, session, scope, new Date()), { isolationLevel: "RepeatableRead", timeout: 30_000 });
}

export async function purgeInactiveShareLinks(session: ShareManageSession, scope: InactiveShareScope, consent?: PurgeConsent) {
  if (!consent || !/^[a-f0-9]{64}$/.test(consent.revision) || (seesAllCustomers(session) && !consent.allCustomers)) throw purgeChanged();
  try {
    const result = await prisma.$transaction(tx => inspectPurge(tx, session, scope, new Date(), consent), { isolationLevel: "Serializable", timeout: 30_000 });
    return { deleted: result.links, scope };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") throw purgeChanged();
    throw error;
  }
}
