/**
 * In-app notices for the people on a ticket.
 *
 * A ticket used to change hands, status and gain replies without telling anyone: the assignee found out by
 * opening the list, the requester by asking. Each write now leaves a notice for the participants other than
 * whoever made the change, stored in the same transaction as the change and announced once it has committed.
 */
import type { Prisma } from "@prisma/client";

import {
  announceStoredNotifications,
  notificationContentData,
  STORED_NOTIFICATION_SELECT,
  type NotificationType,
  type StoredNotification,
} from "@/lib/notification/service";
import type { NotificationMessage } from "@/lib/notification/message";

type TicketParties = { id: string; teamId: string | null; createdBy: string; assigneeId: string | null };

/** The creator and the assignee, without the actor (who knows) and without anyone in `except`. */
export function ticketNoticeRecipients(
  ticket: Pick<TicketParties, "createdBy" | "assigneeId">,
  actorId: string | null | undefined,
  except: ReadonlyArray<string | null | undefined> = [],
): string[] {
  const skip = new Set([actorId, ...except].filter((id): id is string => Boolean(id)));
  return [...new Set([ticket.createdBy, ticket.assigneeId])].filter((id): id is string => Boolean(id) && !skip.has(id as string));
}

/** Store one notice per recipient that can still sign in; returns the rows for {@link announceTicketNotices}. */
export async function storeTicketNotices(
  tx: Prisma.TransactionClient,
  ticket: Pick<TicketParties, "id" | "teamId">,
  recipientIds: readonly string[],
  type: NotificationType,
  notice: NotificationMessage,
): Promise<StoredNotification[]> {
  if (recipientIds.length === 0) return [];
  const users = await tx.user.findMany({
    where: { id: { in: [...recipientIds] }, status: { not: "DISABLED" } },
    select: { id: true },
  });
  if (users.length === 0) return [];
  return tx.notification.createManyAndReturn({
    select: STORED_NOTIFICATION_SELECT,
    data: users.map((user) => ({
      userId: user.id,
      teamId: ticket.teamId,
      ...notificationContentData({ notice }),
      type,
      actionUrl: `/tickets/${ticket.id}`,
    })),
  });
}

/** Tell the recipients' open pages. Best effort: the rows are stored either way. */
export async function announceTicketNotices(notices: readonly StoredNotification[]): Promise<void> {
  if (notices.length > 0) await announceStoredNotifications(notices).catch(() => undefined);
}
