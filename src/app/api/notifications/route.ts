import { apiCopy } from "@/lib/i18n/api-copy";
import { NextResponse } from "next/server";
import { z } from "zod";

import { withApiRoute } from "@/lib/http/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { idQuerySchema, parseSearchParams } from "@/lib/http/parse-search-params";
import { auditUserAction } from "@/lib/audit/service";
import {
  deleteNotification,
  getUnreadCount,
  listUserNotifications,
  markAllAsRead,
  markAsRead,
} from "@/lib/notification/service";
import { customerInbox, inboxWhere } from "@/lib/notification/inbox";
import { isGlobalTeamManager, type TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";

/**
 * Delete every read notification of the caller's inbox (S4-9): they could only be deleted one by one. The
 * inbox is the one the list shows — the customer in view and platform announcements, or everything for a
 * platform administrator — so nothing outside it is touched. Unread ones stay; the unread count is unchanged.
 */
async function deleteReadNotifications(session: TeamSession): Promise<number> {
  if (!isGlobalTeamManager(session)) {
    return prisma.$executeRaw`DELETE FROM notifications WHERE id IN (SELECT n.id ${customerInbox(session)} AND n."isRead")`;
  }
  return (await prisma.notification.deleteMany({ where: { ...inboxWhere(session), isRead: true } })).count;
}

export const dynamic = "force-dynamic";

// limit/offset paging (not the shared page/pageSize shape): default 50 items,
// capped at 100; offset is non-negative. Unlike the hand-rolled parseInt
// version (which clamped out-of-range values), invalid input is rejected with
// 400 — external callers must send values inside the bounds.
const listNotificationsQuerySchema = z.object({
  countOnly: z.enum(["0", "1"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const patchSchema = z.union([
  z.discriminatedUnion("action", [
    z.object({ action: z.literal("markAllAsRead") }),
    z.object({
      action: z.literal("markAsRead"),
      notificationId: z.string().min(1),
    }),
    z.object({ action: z.literal("delete"), notificationId: z.string().min(1) }),
    z.object({ action: z.literal("deleteRead") }),
  ]),
  // Legacy format support
  z.strictObject({ markAllAsRead: z.literal(true) }),
  z.strictObject({ notificationId: z.string().min(1) }),
]);

export async function GET(request: Request) {
  return withApiRoute(
    request,
    { requireAuth: true, errorMessage: apiCopy("apiCopy.failed.to.fetch.notifications.eb5f4282") },
    async ({ session }) => {
      const { limit, offset, countOnly } = parseSearchParams(request, listNotificationsQuerySchema);
      if (countOnly === "1") return NextResponse.json({ unreadCount: await getUnreadCount(session) });
      const [notifications, unreadCount] = await Promise.all([
        listUserNotifications(session, { limit: limit + 1, skip: offset }),
        getUnreadCount(session),
      ]);
      return NextResponse.json({
        notifications: notifications.slice(0, limit),
        unreadCount,
        limit,
        offset,
        hasMore: notifications.length > limit,
      });
    },
  );
}

export async function PATCH(request: Request) {
  return withApiRoute(
    request,
    {
      requireAuth: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
      bodySchema: patchSchema,
    },
    async ({ session, body }) => {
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
          return NextResponse.json({ success: true, deleted });
        }
      }

      return NextResponse.json({ success: true });
    },
  );
}

export async function DELETE(request: Request) {
  return withApiRoute(
    request,
    {
      requireAuth: true,
      rateLimit: GENERAL_WRITE_LIMIT,
      errorMessage: apiCopy("apiCopy.failed.to.delete.notification.9e1b8991"),
    },
    async ({ session }) => {
      const { id: notificationId } = parseSearchParams(request, idQuerySchema);
      await deleteNotification(notificationId, session);
      await auditUserAction(session.userId, "notification.delete", { notificationId }, undefined, session.currentTeamId);
      return NextResponse.json({ success: true });
    },
  );
}
