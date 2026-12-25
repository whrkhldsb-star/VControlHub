import { type Locale } from "@/lib/i18n/core";
import { isRecord } from "@/lib/type-guards";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { Prisma } from "@prisma/client";
import { activeCustomerTeamWhere, isGlobalTeamManager, rawServerScope, type TeamSession } from "@/lib/auth/team-scope";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { loadApiTokenOwnerSession } from "@/lib/auth/owner-session";
import { isCommandDerivedTitle, canViewerReadCommandBody, resolveCommandBodyOwners } from "@/lib/audit/command-title";
import { backgroundCopyLocale } from "@/lib/i18n/api-copy";
import { renderNotificationFallback, type NotificationMessageCode, type NotificationParams } from "./message";
import { serverUiT } from "@/lib/i18n/ui-catalogs.server";
import { prisma } from "@/lib/db";
import { serializeBigInt, toJsonDto } from "@/lib/format/bigint-json";

export const PLATFORM_ANNOUNCEMENT = "announcement";

/** A stored notification row: as much of it as the recipient's open pages are told. */
export type StoredNotification = {
  id: string;
  type: string;
  userId: string;
  title: string;
  message: string;
  messageCode: string | null;
  messageParams: unknown;
  actionUrl: string | null;
  teamId: string | null;
  /** Good news is stored read (./settled.ts). */
  isRead: boolean;
  createdAt: Date;
};

/** The columns of a `StoredNotification`, for a `select`. */
export const STORED_NOTIFICATION_SELECT = {
  id: true,
  type: true,
  userId: true,
  title: true,
  message: true,
  messageCode: true,
  messageParams: true,
  actionUrl: true,
  teamId: true,
  isRead: true,
  createdAt: true,
} as const;

/** Worker pushes and older page callers only have the account id. A customer
 * account has exactly one live membership, the same source as session verification. */
export async function currentRecipient(userId: string): Promise<TeamSession | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId, status: { not: "DISABLED" } },
    select: {
      roles: { where: { role: { key: "admin" } }, select: { roleId: true } },
      teamMembership: { select: { teamId: true, team: { select: { deletedAt: true } } } },
    },
  });
  if (!user) return null;
  const membership = user.teamMembership;
  return {
    userId,
    roles: user.roles.length ? ["admin"] : [],
    currentTeamId: membership && !membership.team.deletedAt ? membership.teamId : null,
  };
}

export function inboxWhere(session: TeamSession): Prisma.NotificationWhereInput {
  const { userId, currentTeamId } = session;
  if (isGlobalTeamManager(session)) return { userId };
  const announcement = { teamId: null, type: PLATFORM_ANNOUNCEMENT };
  return { userId, OR: currentTeamId ? [{ teamId: currentTeamId }, announcement] : [announcement] };
}

/**
 * Delete every read notification of the caller's inbox: they could only be deleted one by one. The
 * inbox is the one the list shows — the customer in view and platform announcements, or everything for a
 * platform administrator — so nothing outside it is touched. Unread ones stay; the unread count is unchanged.
 */
export async function deleteReadNotifications(session: TeamSession): Promise<number> {
  if (!isGlobalTeamManager(session)) {
    return prisma.$executeRaw`DELETE FROM notifications WHERE id IN (SELECT n.id ${customerInbox(session)} AND n."isRead")`;
  }
  return (await prisma.notification.deleteMany({ where: { ...inboxWhere(session), isRead: true } })).count;
}

// A live socket has no request locale. Give the page both readings of a stored failure.
function visibleParams(row: StoredNotification, locale?: Locale) {
  const params = toJsonDto(row.messageParams);
  if (!isRecord(params) || typeof params.error !== "string") return params;
  const error = params.error;
  return {
    ...params, error: localizeStoredSentence(error, locale ?? "zh"),
    ...(!locale && { errorEn: localizeStoredSentence(error, "en") }),
  };
}

export function pushPayload(row: StoredNotification) {
  return {
    id: row.id,
    title: row.title,
    message: row.message,
    messageCode: row.messageCode,
    messageParams: visibleParams(row),
    actionUrl: row.actionUrl,
    teamId: row.teamId,
    isRead: row.isRead,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Socket delivery has no request session. Resolve membership, account status
 * and the notification together so a transfer cannot mix two database snapshots. */
function incidentReadable(hostScope: Prisma.Sql) {
  return Prisma.sql`(n.type NOT IN ('server_alert', 'alert_resolved')
    OR COALESCE(n."actionUrl", '') NOT LIKE '/alert-rules?incident=%'
    OR EXISTS (SELECT 1 FROM alert_incidents i JOIN alert_rules ar ON ar.id = i."ruleId"
      WHERE n."actionUrl" = '/alert-rules?incident=' || i.id AND ar."teamId" IS NOT DISTINCT FROM n."teamId"
      AND (i."serverId" IS NULL OR EXISTS (SELECT 1 FROM servers s WHERE s.id = i."serverId" AND ${hostScope}))))`;
}

export function customerInbox(session: TeamSession) {
  return Prisma.sql`FROM notifications n WHERE n."userId" = ${session.userId}
    AND (n."teamId" = ${session.currentTeamId} OR (n."teamId" IS NULL AND n.type = ${PLATFORM_ANNOUNCEMENT}))
    AND ${incidentReadable(rawServerScope(session, "canRead"))}`;
}

function liveInbox(userId: string) {
  return Prisma.sql`FROM notifications n
    JOIN "User" u ON u.id = n."userId"
    LEFT JOIN team_members m ON m."userId" = u.id
    LEFT JOIN teams t ON t.id = m."teamId" AND t."deletedAt" IS NULL
    WHERE u.id = ${userId} AND u.status <> 'DISABLED' AND (
      (n."teamId" = t.id AND ${incidentReadable(Prisma.sql`s."teamId" = t.id AND NOT EXISTS
        (SELECT 1 FROM user_server_access a WHERE a."serverId" = s.id AND a."userId" = u.id AND NOT a."canRead")`)}) OR (n."teamId" IS NULL AND n.type = ${PLATFORM_ANNOUNCEMENT})
      OR EXISTS (SELECT 1 FROM "UserRole" ur JOIN "Role" r ON r.id = ur."roleId"
        WHERE ur."userId" = u.id AND r.key = 'admin')
    )`;
}

const commandCodes: Record<string, NotificationMessageCode> = { command_pending: "commandPending", command_approved: "commandApproved", command_rejected: "commandRejected", command_completed: "commandCompleted", command_failed: "commandFailed" };
// The stored code may also say how a request was released or ended; any other stored code reads as its type's.
const commandCodeVariants: Partial<Record<string, readonly NotificationMessageCode[]>> = { command_approved: ["commandAutoSubmitted", "commandConfirmed", "commandSubmitted"], command_completed: ["commandAutoCompleted"], command_failed: ["commandCancelled", "commandAutoFailed"] };

function commandCode(row: StoredNotification): NotificationMessageCode {
  return commandCodeVariants[row.type]?.find(code => code === row.messageCode) ?? commandCodes[row.type]!;
}

function requestId(row: StoredNotification) {
  if (!Object.hasOwn(commandCodes, row.type)) return null;
  const params = row.messageParams as Record<string, unknown> | null;
  if (typeof params?.requestId === "string") return params.requestId;
  return row.actionUrl?.startsWith("/requests?") ? new URLSearchParams(row.actionUrl.slice(10)).get("requestId") : null;
}

export function protectedNotice(row: StoredNotification) {
  return Object.hasOwn(commandCodes, row.type) || row.messageCode === "quickServiceInstalled" || row.messageCode === "quickServiceInstallFailed" || (row.type === "system" && row.actionUrl === "/quick-services" && !row.messageCode);
}

/** Never trust the historical rendered fallback or title parameter. Rebuild from the referenced resource. */
export async function projectInboxRows<R extends StoredNotification>(rows: R[], session: TeamSession, db: Prisma.TransactionClient) {
  if (!rows.some(protectedNotice)) return rows;
  const ids = [...new Set(rows.flatMap(r => requestId(r) ?? []))];
  const live = ids.length ? await loadApiTokenOwnerSession(session.userId, undefined, db) : null;
  const commands = live && sessionHasPermission(live, "command:read") && sessionHasPermission(session, "command:read") ? await db.commandRequest.findMany({
    where: { id: { in: ids }, AND: [activeCustomerTeamWhere(session), activeCustomerTeamWhere(live)] },
    select: { id: true, title: true, command: true, requesterId: true, teamId: true, origin: true, idempotencyKey: true },
  }) : [];
  const byId = new Map(commands.map(row => [row.id, row]));
  const owners = await resolveCommandBodyOwners(commands, db);
  return rows.map(row => {
    if (!protectedNotice(row)) return row;
    const id = requestId(row);
    const cmd = id ? byId.get(id) : null;
    const owner = id ? owners.get(id) : null;
    const quick = !Object.hasOwn(commandCodes, row.type);
    const code = quick ? row.messageCode === "quickServiceInstallFailed" ? "quickServiceInstallFailed" : "quickServiceInstalled" : commandCode(row);
    const params: NotificationParams = quick ? { name: typeof (row.messageParams as { name?: unknown })?.name === "string" ? (row.messageParams as { name: string }).name : "", ...(code === "quickServiceInstallFailed" && { errorKey: "qsPage.reveal.failureDetail" }) }
      : cmd && cmd.teamId === row.teamId && (!isCommandDerivedTitle(cmd.title, cmd.command) || (live && canViewerReadCommandBody(live, owner) && canViewerReadCommandBody(session, owner)))
        ? { title: cmd.title } : { titleKey: "notification.command.generic" };
    return { ...row, ...renderNotificationFallback({ code, params }, backgroundCopyLocale() ?? "zh", serverUiT), messageCode: code, messageParams: params };
  });
}

export async function getVisibleNotificationForPush(userId: string, id: string) {
  return prisma.$transaction(async db => {
    const [row] = await db.$queryRaw<StoredNotification[]>`SELECT n.* ${liveInbox(userId)} AND n.id = ${id}`;
    if (!row) return null;
    if (!protectedNotice(row)) return pushPayload(row);
    const session = await loadApiTokenOwnerSession(userId, undefined, db);
    if (!session) return null;
    return pushPayload((await projectInboxRows([row], session, db))[0]!);
  }, { isolationLevel: "RepeatableRead" });
}

type InboxOptions = {
  unreadOnly?: boolean;
  /** Unread before read, each newest first. Not with `before`. */
  unreadFirst?: boolean;
  limit?: number;
  skip?: number;
  before?: { createdAt: Date; id: string };
};

export async function listUserNotifications(viewer: TeamSession | string, opts?: InboxOptions) {
  const session = typeof viewer === "string" ? await loadApiTokenOwnerSession(viewer) : viewer;
  if (!session) return [];
  const locale = await getServerLocale();
  return prisma.$transaction(async tx => {
    const before = opts?.before;
    const skip = before ? 0 : opts?.skip ?? 0;
    let filter: Pick<Prisma.NotificationFindManyArgs, "where" | "take" | "skip">;
    if (!isGlobalTeamManager(session)) {
      const ids = await tx.$queryRaw<{ id: string }[]>`SELECT n.id ${customerInbox(session)}
        ${opts?.unreadOnly ? Prisma.sql`AND NOT n."isRead"` : Prisma.empty}
        ${before ? Prisma.sql`AND (n."createdAt", n.id) < (${before.createdAt}, ${before.id})` : Prisma.empty}
        ORDER BY ${opts?.unreadFirst ? Prisma.sql`n."isRead",` : Prisma.empty} n."createdAt" DESC, n.id DESC LIMIT ${opts?.limit ?? 50} OFFSET ${skip}`;
      filter = { where: { id: { in: ids.map(row => row.id) } } };
    } else {
      filter = {
        where: {
          ...inboxWhere(session),
          ...(opts?.unreadOnly && { isRead: false }),
          ...(before && { OR: [
            { createdAt: { lt: before.createdAt } },
            { createdAt: before.createdAt, id: { lt: before.id } },
          ] }),
        },
        take: opts?.limit ?? 50,
        ...(skip > 0 && { skip }),
      };
    }
    const rows = await tx.notification.findMany({
      ...filter,
      orderBy: [...(opts?.unreadFirst ? [{ isRead: "asc" as const }] : []), { createdAt: "desc" }, { id: "desc" }],
      include: { team: { select: { name: true } } },
    });
    const visible = await projectInboxRows(rows, session, tx);
    return visible.map(row => ({ ...row, messageParams: visibleParams(row, locale) }));
  }, { isolationLevel: "RepeatableRead" });
}

export async function getUnreadCount(viewer: TeamSession | string): Promise<number> {
  const session = typeof viewer === "string" ? await currentRecipient(viewer) : viewer;
  if (!session) return 0;
  if (!isGlobalTeamManager(session)) {
    const [row] = await prisma.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count ${customerInbox(session)} AND NOT n."isRead"`;
    return row?.count ?? 0;
  }
  return prisma.notification.count({
    where: { ...inboxWhere(session), isRead: false },
  });
}

/**
 * The unread count with the moment its counting statement started, in
 * microseconds of database time. Counts are pushed from several places and
 * processes (the web server, the worker through the notification bus) and
 * can arrive out of order: a count read earlier must not replace one read
 * later, so the browser keeps the newest by this stamp.
 */
export async function readUnreadCount(userId: string): Promise<{ count: number; asOfUs: number | string }> {
  const [row] = await prisma.$queryRaw<Array<{ count: number; asOfUs: bigint }>>`
    SELECT count(*)::int AS count, (extract(epoch FROM statement_timestamp()) * 1000000)::bigint AS "asOfUs"
    ${liveInbox(userId)} AND n."isRead" = false`;
  return { count: row?.count ?? 0, asOfUs: serializeBigInt(row?.asOfUs ?? 0) };
}
