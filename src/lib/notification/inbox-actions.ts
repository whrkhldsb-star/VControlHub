import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import type { TeamSession } from "@/lib/auth/team-scope";
import { deleteReadNotifications } from "./inbox";
import { deleteNotification, getUnreadCount, listUserNotifications, markAllAsRead, markAsRead } from "./service";

// Offset remains available for callers that address pages by position.
export const inboxQuerySchema = z.object({
  countOnly: z.enum(["0", "1"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  cursorCreatedAt: z.iso.datetime().optional(),
  cursorId: z.string().min(1).max(512).optional(),
  /** What is unread before what is read, each newest first: the bell's one page. */
  unreadFirst: z.enum(["0", "1"]).optional(),
}).refine(query => Boolean(query.cursorCreatedAt) === Boolean(query.cursorId) && !(query.unreadFirst === "1" && query.cursorId));

export const inboxActionSchema = z.union([
  z.discriminatedUnion("action", [
    z.object({ action: z.literal("markAllAsRead") }),
    z.object({
      action: z.literal("markAsRead"),
      notificationId: z.string().min(1),
    }),
    z.object({ action: z.literal("delete"), notificationId: z.string().min(1) }),
    z.object({ action: z.literal("deleteRead") }),
  ]),
  // The first clients sent a single flag or notification id without an action.
  z.strictObject({ markAllAsRead: z.literal(true) }),
  z.strictObject({ notificationId: z.string().min(1) }),
]);

export async function readInbox(session: TeamSession, query: z.infer<typeof inboxQuerySchema>) {
  if (query.countOnly === "1") return { unreadCount: await getUnreadCount(session) };
  return readInboxPage(session, query);
}

export async function readInboxPage(session: TeamSession, query: z.infer<typeof inboxQuerySchema> = { limit: 50, offset: 0 }) {
  const { limit, cursorCreatedAt, cursorId } = query;
  const before = cursorCreatedAt && cursorId ? { createdAt: new Date(cursorCreatedAt), id: cursorId } : undefined;
  const offset = before ? 0 : query.offset;
  const [notifications, unreadCount] = await Promise.all([
    listUserNotifications(session, { limit: limit + 1, skip: offset, ...(query.unreadFirst === "1" && { unreadFirst: true }), ...(before && { before }) }),
    getUnreadCount(session),
  ]);
  return {
    notifications: notifications.slice(0, limit).map(row => ({
      ...row,
      teamName: row.team?.name ?? null,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    })),
    unreadCount,
    limit,
    offset,
    hasMore: notifications.length > limit,
  };
}

export async function applyInboxAction(session: TeamSession, body: z.infer<typeof inboxActionSchema>) {
  const operation = "action" in body ? body
    : "markAllAsRead" in body ? { action: "markAllAsRead" as const }
    : { action: "markAsRead" as const, notificationId: body.notificationId };
  switch (operation.action) {
    case "markAllAsRead":
      await markAllAsRead(session);
      await auditUserAction(
        session.userId,
        "notification.update",
        { scope: "markAllAsRead" },
        undefined,
        session.currentTeamId,
      );
      break;
    case "markAsRead":
      await markAsRead(operation.notificationId, session);
      await auditUserAction(
        session.userId,
        "notification.update",
        { scope: "markAsRead", notificationId: operation.notificationId },
        undefined,
        session.currentTeamId,
      );
      break;
    case "delete":
      await deleteNotification(operation.notificationId, session);
      await auditUserAction(
        session.userId,
        "notification.delete",
        { notificationId: operation.notificationId },
        undefined,
        session.currentTeamId,
      );
      break;
    case "deleteRead": {
      const deleted = await deleteReadNotifications(session);
      await auditUserAction(session.userId, "notification.delete", { scope: "read", deleted }, undefined, session.currentTeamId);
      return { success: true, deleted };
    }
  }

  return { success: true };
}
