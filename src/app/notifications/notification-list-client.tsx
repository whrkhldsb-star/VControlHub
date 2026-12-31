"use client";

import { useState, useCallback, useEffect, memo, type ReactNode } from "react";
import Link from "next/link";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { publishInboxChange, updateInboxRows, useInboxChanges } from "@/lib/hooks/use-inbox-changes";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { getSafeNotificationActionUrl } from "@/lib/notification/action-url";
import { CountBadge, EmptyState, ToggleChip, PageHeader } from "@/components/page-shell";
import { useGateRoute } from "@/lib/auth/use-gate-route";
import { useI18n } from "@/lib/i18n/use-locale";
import type { Locale } from "@/lib/i18n/translations";
import { AlertTriangle, Bell, Check, ChevronRight, ClipboardList, Download, Server, X } from "@/components/icons";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RowActions } from "@/components/row-actions-menu";
import { cn } from "@/lib/ui/cn";
import { localizeNotification } from "@/lib/notification/message";
import { useNotificationLink } from "@/components/use-notification-link";
import { formatNotificationTimeAgo } from "@/lib/notification/time-ago";

type NotificationItem = {
  id: string;
  type: string;
  title: string;
  message: string;
  messageCode?: string | null;
  messageParams?: unknown;
  isRead: boolean;
  actionUrl: string | null;
  createdAt: string;
  teamId?: string | null;
  teamName?: string | null;
};

type Props = {
  initialNotifications: NotificationItem[];
  initialUnreadCount: number;
  initialHasMore?: boolean;
  initialNow: string;
};

const typeIcon: Record<string, ReactNode> = {
  command_pending: <ClipboardList size={18} aria-hidden="true" />,
  command_approved: <Check size={18} aria-hidden="true" />,
  command_rejected: <X size={18} aria-hidden="true" />,
  command_completed: <Check size={18} aria-hidden="true" />,
  command_failed: <X size={18} aria-hidden="true" />,
  download_completed: <Download size={18} aria-hidden="true" />,
  download_failed: <AlertTriangle size={18} aria-hidden="true" />,
  server_alert: <Server size={18} aria-hidden="true" />,
  ai_waiting: <ClipboardList size={18} aria-hidden="true" />,
  ticket_assigned: <ClipboardList size={18} aria-hidden="true" />,
  ticket_status: <ClipboardList size={18} aria-hidden="true" />,
  ticket_comment: <ClipboardList size={18} aria-hidden="true" />,
  ticket_escalation: <AlertTriangle size={18} aria-hidden="true" />,
  system: <Bell size={18} aria-hidden="true" />,
};

const NotificationRow = memo(function NotificationRow({
  notification: n,
  t,
  locale,
  nowMs,
  showCustomer,
  wouldSwitch,
  onOpen,
  onOpened,
  onMarkRead,
  onDelete,
}: {
  notification: NotificationItem;
  t: (k: string, vars?: Record<string, string | number>) => string;
  locale: Locale;
  nowMs: number;
  showCustomer: boolean;
  wouldSwitch: ReturnType<typeof useNotificationLink>["wouldSwitch"];
  onOpen: ReturnType<typeof useNotificationLink>["onOpen"];
  /** "View" was followed: the notification has been read. */
  onOpened: (id: string) => void;
  onMarkRead: (id: string) => void;
  onDelete: (notification: NotificationItem) => void;
}) {
  const text = localizeNotification(n, t, locale);
  return (
    <article
      data-card
      data-unread={n.isRead ? undefined : ""}
      className={`group transition-colors duration-150 hover:bg-[var(--surface-hover)] focus-within:ring-2 focus-within:ring-[var(--accent)]/40 ${
        n.isRead ? "" : "shadow-[inset_3px_0_0_var(--accent),var(--shadow-xs)]"
      }`}
    >
      <div className="flex items-start gap-3">
        <span className="text-lg mt-0.5 shrink-0" aria-hidden="true">{typeIcon[n.type] ?? <Bell size={18} aria-hidden="true" />}</span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <h3 className={cn("ui-title-group min-w-0 wrap-anywhere", n.isRead && "font-medium text-[var(--text-muted)]")}>{text.title}</h3>
            {!n.isRead && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" aria-hidden="true" />}
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)] leading-relaxed">{text.message}</p>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
            <span className="text-[var(--text-muted)]">{formatNotificationTimeAgo(n.createdAt, nowMs, t, locale)}</span>
            {showCustomer && n.teamName ? <span className="text-[var(--text-muted)]">{t("notificationsPage.customer", { name: n.teamName })}</span> : null}
            {n.actionUrl && (
              <Link
                href={getSafeNotificationActionUrl(n.actionUrl)}
                data-scope-switch-link={wouldSwitch(n) ? "true" : undefined}
                onClick={(event) => {
                // Following the link is reading it: it stayed unread (and counted in the bell) until
                // the reader came back and pressed "mark as read" as well.
                if (!n.isRead) onOpened(n.id);
                onOpen(n)(event);
              }}
                className="rounded-lg px-1 py-0.5 font-medium text-[var(--accent)] transition hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40"
              >
                {t("notificationsPage.action.view")}
                <ChevronRight size={12} aria-hidden className="ml-0.5 inline" />
              </Link>
            )}
            <RowActions
              name={text.title}
              className="ml-auto"
              primary={!n.isRead && { label: t("notificationsPage.action.markOne"), onSelect: () => onMarkRead(n.id) }}
              items={[{ label: t("notificationsPage.action.delete"), onSelect: () => onDelete(n), danger: true }]}
            />
          </div>
        </div>
      </div>
    </article>
  );
}, (prev, next) => {
  const p = prev.notification, n = next.notification;
  return (
    p.id === n.id &&
    p.type === n.type &&
    p.title === n.title &&
    p.message === n.message &&
    p.messageCode === n.messageCode &&
    p.messageParams === n.messageParams &&
    p.isRead === n.isRead &&
    p.teamId === n.teamId &&
    p.teamName === n.teamName &&
    p.actionUrl === n.actionUrl &&
    p.createdAt === n.createdAt &&
    prev.locale === next.locale &&
    prev.nowMs === next.nowMs &&
    prev.t === next.t &&
    prev.showCustomer === next.showCustomer &&
    prev.wouldSwitch === next.wouldSwitch &&
    prev.onOpen === next.onOpen &&
    prev.onOpened === next.onOpened &&
    prev.onMarkRead === next.onMarkRead &&
    prev.onDelete === next.onDelete
  );
});

function useNotificationFeed({ initialNotifications, initialUnreadCount, initialHasMore }: Props) {
  const { t } = useI18n();
  // The list and the unread count change together, in one update: deciding
  // the count from a stale copy of the list let a delete and a mark-read
  // that finished together both subtract the same notification.
  const [{ notifications, unreadCount }, setView] = useState({ notifications: initialNotifications, unreadCount: initialUnreadCount });
  const setNotifications = useCallback((update: (prev: NotificationItem[]) => NotificationItem[]) =>
    setView((view) => ({ ...view, notifications: update(view.notifications) })), []);
  const [error, setError] = useState<string | null>(null);
  /** What the last bulk deletion did, said once. */
  const [info, setInfo] = useState<string | null>(null);
  const [confirmClearRead, setConfirmClearRead] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<NotificationItem | null>(null);
  const { run: runBulk, busyKey } = useAsyncAction();
  const bulkBusy = busyKey !== null;
  // The boundary belongs to the server page even when the last displayed row is deleted.
  const [cursor, setCursor] = useState(() => (initialHasMore ?? initialNotifications.length >= 50) ? initialNotifications.at(-1) : undefined);
  const hasMore = Boolean(cursor);
  const [requested, setRequested] = useState<NotificationItem>();

  const [revision, setRevision] = useState(0);
  useInboxChanges(change => {
    if (change.kind !== "arrival") setRevision(value => value + 1);
    setView(view => {
      if (change.kind === "arrival") {
        const { row } = change;
        if (view.notifications.some(item => item.id === row.id)) return view;
        const item = { ...row, type: "system", actionUrl: row.actionUrl ?? null, isRead: row.isRead ?? false };
        return { notifications: [item, ...view.notifications], unreadCount: view.unreadCount + Number(!item.isRead) };
      }
      const rows = updateInboxRows(view.notifications, change);
      if (change.kind === "clearRead") return { ...view, notifications: rows };
      const target = view.notifications.find(item => item.id === change.id);
      const count = change.id ? view.unreadCount - Number(Boolean(target && !target.isRead)) : 0;
      return { notifications: rows, unreadCount: Math.max(0, count) };
    });
  });

  async function markAllRead() {
    setError(null);
    setInfo(null);
    await runBulk("mark-all", async () => {
      await api.patch("/api/notifications", { action: "markAllAsRead" });
      publishInboxChange({ kind: "read" });
    }, { fallback: t("notificationsPage.error.markAllFailed"), onError: setError });
  }

  const markOneRead = useCallback(async (id: string) => {
    setError(null);
    try {
      await api.patch("/api/notifications", { action: "markAsRead", notificationId: id });
      publishInboxChange({ kind: "read", id });
    } catch (err) {
      setError(getErrorMessage(err, t("notificationsPage.error.markOneFailed")));
    }
  }, [t]);

  /**
   * Read by being opened. The page is usually left by the same click, so this does not wait or report: the
   * row is shown read at once and the request is sent to outlive the navigation. If it fails, the
   * notification is simply still unread on the next visit.
   */
  const markOpenedRead = useCallback((id: string) => {
    setView((view) => {
      const target = view.notifications.find((n) => n.id === id);
      if (!target || target.isRead) return view;
      return {
        notifications: view.notifications.map((n) => (n.id === id ? { ...n, isRead: true } : n)),
        unreadCount: Math.max(0, view.unreadCount - 1),
      };
    });
    void api.patch("/api/notifications", { action: "markAsRead", notificationId: id }, { keepalive: true })
      .then(() => publishInboxChange({ kind: "read", id })).catch(() => undefined);
  }, []);

  async function deleteOne() {
    if (!pendingDelete) return;
    const { id } = pendingDelete;
    setError(null);
    await api.delete(`/api/notifications?id=${encodeURIComponent(id)}`);
    publishInboxChange({ kind: "delete", id, unread: !pendingDelete.isRead });
    setPendingDelete(null);
  }

  /** Delete every read notification at once: they could only go one by one. Unread ones stay. */
  async function clearRead() {
    setError(null);
    setInfo(null);
    // A refusal is said on the page; the dialog closes either way.
    await runBulk("clear-read", async () => {
      const result = await api.patch<{ deleted?: number }>("/api/notifications", { action: "deleteRead" });
      publishInboxChange({ kind: "clearRead" });
      setInfo(t("notificationsPage.clearRead.done", { count: result?.deleted ?? 0 }));
      setConfirmClearRead(false);
    }, {
      fallback: t("notificationsPage.error.clearReadFailed"),
      onError: (message) => {
        setError(message);
        setConfirmClearRead(false);
      },
    });
  }

  // When deletion empties the page, continue from the last server cursor even if its row is gone.
  const next = requested ?? (notifications.length === 0 && !error ? cursor : undefined);
  const query = next && new URLSearchParams({ limit: "50", cursorCreatedAt: next.createdAt, cursorId: next.id });
  const { loading: loadingMore } = useApiResource({
    // Bulk writes also affect unloaded rows. Cancel the old read and resume from the same cursor afterwards.
    key: !bulkBusy && query ? JSON.stringify([revision, query.toString()]) : null,
    fetcher: (signal) => api.get<{ notifications: NotificationItem[]; hasMore: boolean }>(`/api/notifications?${query}`, { signal }),
    onSuccess: (data) => {
      setRequested(undefined);
      const batch = data.notifications;
      setNotifications((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...batch.filter((x) => !seen.has(x.id))];
      });
      setCursor(data.hasMore ? batch.at(-1) : undefined);
    },
    onError: (err) => {
      setRequested(undefined);
      setError(getErrorMessage(err, t("notificationsPage.error.loadMoreFailed")));
    },
  });

  function loadMore() {
    setError(null);
    setRequested(cursor);
  }

  return {
    notifications, unreadCount, error, setError, info, setInfo, confirmClearRead,
    setConfirmClearRead, pendingDelete, setPendingDelete, busyKey, bulkBusy, hasMore, markAllRead,
    markOneRead, markOpenedRead, deleteOne, clearRead, loadingMore, loadMore,
  };
}

export function NotificationListClient(props: Props) {
  const { initialNow } = props;
  const { t, locale } = useI18n();
  // "5 minutes ago" moves on while the page stays open: it stayed at the time the server rendered it.
  // The first value is the server's, so the hydrated page reads as the rendered one.
  const [nowMs, setNowMs] = useState(() => {
    const parsedNow = Date.parse(initialNow);
    return Number.isFinite(parsedNow) ? parsedNow : 0;
  });
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const {
    notifications, unreadCount, error, setError, info, setInfo, confirmClearRead,
    setConfirmClearRead, pendingDelete, setPendingDelete, busyKey, bulkBusy, hasMore, markAllRead,
    markOneRead, markOpenedRead, deleteOne, clearRead, loadingMore, loadMore,
  } = useNotificationFeed(props);
  // Unread-only view: with hundreds of read notifications, finding the new
  // ones meant scrolling past all history.
  const [unreadOnly, setUnreadOnly] = useState(false);
  const { showCustomer, wouldSwitch, onOpen, switchDialog } = useNotificationLink();
  const gate = useGateRoute();
  const canManageAlerts = gate.can("notification:manage");
  const canManageSettings = gate.can("user:manage");

  const description = unreadCount > 0 ? t("notificationsPage.unread", { count: unreadCount })
    : unreadOnly ? undefined : t("notificationsPage.allRead");
  const header = (
    <PageHeader eyebrow={t("notificationsPage.eyebrow")} title={t("notificationsPage.title")} description={description} />
  );
  if (notifications.length === 0 && !hasMore) {
    // Say where notifications come from, and offer the setup that makes them arrive to those who can do it.
    return (
      <>{header}<EmptyState
        icon={<Bell size={36} className="text-[var(--text-muted)]" aria-hidden="true" />}
        variant="boxed"
        title={t("notificationsPage.empty")}
        text={t("notificationsPage.emptySources")}
        action={<div className="flex flex-wrap justify-center gap-2">
          <ButtonLink href="/announcements" size="sm" variant="secondary">{t("notificationsPage.emptyAction.announcements")}</ButtonLink>
          {canManageAlerts && <ButtonLink href="/alert-rules" size="sm" variant="secondary">{t("notificationsPage.emptyAction.alertRules")}</ButtonLink>}
          {canManageSettings && <ButtonLink href="/settings#notifications" size="sm" variant="secondary">{t("notificationsPage.emptyAction.smtp")}</ButtonLink>}
        </div>}
      /></>
    );
  }

  const visible = unreadOnly ? notifications.filter((n) => !n.isRead) : notifications;

  return (
    <>{header}<div className="space-y-3">
      {error && <Notice tone="danger" compact onDismiss={() => setError(null)} dismissLabel={t("common.close")}>{error}</Notice>}
      {info && <Notice tone="success" compact onDismiss={() => setInfo(null)} dismissLabel={t("common.close")}>{info}</Notice>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ToggleChip active={unreadOnly} onClick={() => setUnreadOnly((v) => !v)} ariaLabel={t("notificationsPage.action.unreadOnly")}>
          {t("notificationsPage.action.unreadOnly")}
          {unreadCount > 0 ? <CountBadge>{unreadCount}</CountBadge> : null}
        </ToggleChip>
        <div className="flex flex-wrap items-center gap-2">
          {unreadCount > 0 && (
            <ActionButton size="sm" variant="ghost" onClick={markAllRead} loading={busyKey === "mark-all"} disabled={bulkBusy}>
              {t("notificationsPage.action.markAll")}
            </ActionButton>
          )}
          {/* Also when the read ones are further down: the server clears them all. */}
          {notifications.some((n) => n.isRead) || hasMore ? (
            <ActionButton size="sm" variant="ghost" onClick={() => setConfirmClearRead(true)} disabled={bulkBusy} className="hover:text-[var(--danger)]">
              {t("notificationsPage.action.clearRead")}
            </ActionButton>
          ) : null}
        </div>
      </div>
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("notificationsPage.deleteOne.title")}
        description={pendingDelete && <p className="wrap-anywhere">{t("notificationsPage.deleteOne.desc", { title: localizeNotification(pendingDelete, t, locale).title })}</p>}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("notificationsPage.deleteOne.confirm")}
        errorFallback={t("notificationsPage.error.deleteFailed")}
        onCancel={() => setPendingDelete(null)}
        onConfirm={deleteOne}
      />
      <ConfirmDialog
        open={confirmClearRead}
        title={t("notificationsPage.clearRead.title")}
        description={t("notificationsPage.clearRead.desc")}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("notificationsPage.clearRead.confirm")}
        busy={bulkBusy}
        onCancel={() => { if (!bulkBusy) setConfirmClearRead(false); }}
        onConfirm={() => void clearRead()}
      />
      {unreadOnly && visible.length === 0 ? (
        // Nothing unread among the loaded ones: say so (it was a blank area), and whether more may be further down.
        <EmptyState
          variant="boxed"
          icon={<Bell size={24} aria-hidden="true" />}
          title={unreadCount > 0 ? t("notificationsPage.unreadFurther", { count: unreadCount }) : t("notificationsPage.allRead")}
          action={
            <ActionButton size="sm" variant="secondary" onClick={() => setUnreadOnly(false)}>
              {t("notificationsPage.action.showAll")}
            </ActionButton>
          }
        />
      ) : null}
      {visible.map((n) => (
        <NotificationRow
          key={n.id}
          notification={n}
          t={t}
          locale={locale}
          nowMs={nowMs}
          showCustomer={showCustomer}
          wouldSwitch={wouldSwitch}
          onOpen={onOpen}
          onOpened={markOpenedRead}
          onMarkRead={markOneRead}
          onDelete={setPendingDelete}
        />
      ))}
      {hasMore ? (
        <div className="flex justify-center pt-2">
          <ActionButton size="sm" variant="secondary"
            onClick={loadMore}
            disabled={loadingMore || bulkBusy}>
            {loadingMore ? t("notificationsPage.loadingMore") : t("notificationsPage.loadMore")}
          </ActionButton>
        </div>
      ) : null}
      {switchDialog}
    </div></>
  );
}
