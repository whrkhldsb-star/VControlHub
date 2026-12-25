import { requireSession } from "@/lib/auth/require-session";
import { readInboxPage } from "@/lib/notification/inbox-actions";

import { NotificationListClient } from "./notification-list-client";
import { PageShell } from "@/components/page-shell";

export const dynamic = "force-dynamic";

export default async function NotificationsPage() {
  const session = await requireSession("/notifications");
  const { notifications, unreadCount, hasMore } = await readInboxPage(session);

  return (
    <PageShell>
      <NotificationListClient
        initialNotifications={notifications}
        initialHasMore={hasMore}
        initialUnreadCount={unreadCount}
        initialNow={new Date().toISOString()}
      />
    </PageShell>
  );
}
