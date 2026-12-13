import { z } from "zod";
import { auditUserAction } from "@/lib/auth/audit-log";
import type { TeamSession } from "@/lib/auth/team-scope";
import { deleteReadNotifications } from "./inbox";
import { deleteNotification, getUnreadCount, listUserNotifications, markAllAsRead, markAsRead } from "./service";

// limit/offset paging (not the shared page/pageSize shape): default 50 items,
// capped at 100; offset is non-negative. Unlike the hand-rolled parseInt
// version (which clamped out-of-range values), invalid input is rejected with
// 400 — external callers must send values inside the bounds.
export const inboxQuerySchema = z.object({
  countOnly: z.enum(["0", "1"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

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
  const { limit, offset, countOnly } = query;
  if (countOnly === "1") return { unreadCount: await getUnreadCount(session) };
  const [notifications, unreadCount] = await Promise.all([
    listUserNotifications(session, { limit: limit + 1, skip: offset }),
    getUnreadCount(session),
  ]);
  return {
    notifications: notifications.slice(0, limit),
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
