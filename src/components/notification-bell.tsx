"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createPortal } from "react-dom";
import { useEffect, useState, useCallback, useMemo, useRef, useLayoutEffect, type MouseEvent } from "react";
import { useWsClientSnapshot } from "@/lib/ws/ws-client-store";
import { api } from "@/lib/http/api-client";
import { getSafeNotificationActionUrl } from "@/lib/notification/action-url";
import { getRefreshIntervalLabel } from "@/lib/preferences/refresh-interval";
import { readUserPreferencesCache } from "@/lib/preferences/browser-cache";
import { defaultUserPreferences } from "@/lib/settings/user-preferences";
import { useRefreshInterval } from "@/lib/preferences/use-refresh-interval";
import { useI18n } from "@/lib/i18n/use-locale";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { getErrorMessage } from "@/lib/http/error-message";
import { localizeNotification, type NotificationMessageCode } from "@/lib/notification/message";
import { useNotificationLink } from "@/components/use-notification-link";
import { formatNotificationTimeAgo } from "@/lib/notification/time-ago";
import { isRecord } from "@/lib/type-guards";
import { resultShownOnPage } from "@/lib/ui/results-on-page";
import { IconBell } from "./nav-icons";
import { useDismiss } from "./ui/menu";
import { useToast } from "./toast-provider";

function playNotificationSound() {
  if (!window.AudioContext) return;
  try {
    const context = new AudioContext();
    const close = () => void context.close().catch(() => {});
    if (context.state !== "running") return close();
    const tone = context.createOscillator();
    const volume = context.createGain();
    tone.frequency.value = 740;
    volume.gain.setValueAtTime(0.035, context.currentTime);
    volume.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.14);
    tone.connect(volume).connect(context.destination);
    tone.onended = close;
    tone.start();
    tone.stop(context.currentTime + 0.15);
  } catch {
    // Browsers can disallow audio before a user gesture.
  }
}

/**
 * Results of commands the AI ran by itself. On the AI page their card shows the result where the owner is looking,
 * and a toast per step covered the composer and its stop button on a phone. The inbox and its badge still count them.
 */
const SHOWN_ON_AI_CARD: ReadonlySet<string> = new Set<NotificationMessageCode>(["commandAutoCompleted", "commandAutoFailed"]);

/** What became of a command: no toast where the page already shows that command's result (`useResultsShownOnPage`). */
const COMMAND_RESULTS: ReadonlySet<string> = new Set<NotificationMessageCode>([
  "commandCompleted", "commandFailed", "commandCancelled", "commandAutoCompleted", "commandAutoFailed",
]);
function resultOnThisPage(code: string | null | undefined, params: unknown): boolean {
  return COMMAND_RESULTS.has(code ?? "") && isRecord(params) && typeof params.requestId === "string" && resultShownOnPage(params.requestId);
}

/* ── Notification bell with real-time WebSocket push ──────── */

export function NotificationBell() {
  const { t, locale } = useI18n();
  const onAiPage = /^\/ai(\/|$)/.test(usePathname() ?? "");
  const [isOpen, setIsOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [notifications, setNotifications] = useState<Array<{
    id: string; type: string; title: string; message: string; messageCode?: string | null; messageParams?: unknown;
    isRead: boolean; actionUrl: string | null; createdAt: string;
    teamId?: string | null; team?: { name: string } | null;
  }>>([]);
  const { showCustomer, wouldSwitch, onOpen, switchDialog } = useNotificationLink();
  const [feedback, setFeedback] = useState<{ type: "error" | "info"; message: string } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [listState, setListState] = useState<"initial" | "loading" | "refreshing" | "ready" | "error">("initial");
  const hasLoaded = useRef(false);
  const [popoverPos, setPopoverPos] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number } | null>(null);

  // Position the portal popover next to the bell, clamped to the viewport:
  // below it when the bell sits in the top half (top bar), above otherwise.
  const updatePopoverPosition = useCallback(() => {
    const btn = buttonRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const width = Math.min(352, window.innerWidth - 16);
    const gap = 8;
    const margin = 8;
    let left = rect.right - width;
    if (left + width + margin > window.innerWidth) left = window.innerWidth - width - margin;
    if (left < margin) left = margin;
    if (rect.top < window.innerHeight / 2) {
      const top = rect.bottom + gap;
      setPopoverPos({ left, top, maxHeight: Math.max(200, window.innerHeight - top - margin) });
    } else {
      const bottom = window.innerHeight - rect.top + gap;
      setPopoverPos({ left, bottom, maxHeight: Math.max(160, rect.top - gap - margin) });
    }
  }, []);

  // WebSocket real-time updates
  const ws = useWsClientSnapshot();
  const { connected: wsConnected, lastNotification, unreadCount } = ws;
  const wsReady = wsConnected && ws.hasInitialCount;

  // A count belongs to this connection/readiness period. An authoritative frame, disconnect or
  // reconnect invalidates it, but an ordinary notification carries no count and cannot supersede it.
  const countEpoch = useMemo(() => ({ wsConnected, wsReady }), [wsConnected, wsReady]);
  const [fallback, setFallback] = useState<{ epoch: typeof countEpoch; count: number } | null>(null);
  const countRequest = useRef(0);
  const listRequest = useRef(0);
  const pendingSingleReads = useRef(new Set<string>());
  const refreshIntervalSeconds = useRefreshInterval(30);
  const effectiveUnread = !wsReady && fallback?.epoch === countEpoch ? fallback.count : unreadCount;

  const fetchUnread = useCallback(async () => {
    if (wsReady) return;
    const request = ++countRequest.current;
    try {
      const data = await api.get<{ unreadCount?: number }>("/api/notifications?countOnly=1");
      if (request === countRequest.current) setFallback({ epoch: countEpoch, count: data.unreadCount ?? 0 });
    } catch (error) {
      if (request === countRequest.current) setFeedback({ type: "error", message: getErrorMessage(error, t("notificationBell.error.load")) });
    }
  }, [t, countEpoch, wsReady]);

  const fetchList = useCallback(async () => {
    const count = ++countRequest.current, list = ++listRequest.current;
    setListState(hasLoaded.current ? "refreshing" : "loading");
    setFeedback(null);
    try {
      const data = await api.get<{ notifications?: typeof notifications; unreadCount?: number }>("/api/notifications?unreadFirst=1");
      if (list !== listRequest.current) return;
      hasLoaded.current = true;
      setListState("ready");
      setNotifications(data.notifications ?? []);
      if (!wsReady && count === countRequest.current) setFallback({ epoch: countEpoch, count: data.unreadCount ?? 0 });
    } catch (err) {
      if (list !== listRequest.current) return;
      setListState("error");
      setFeedback({ type: "error", message: getErrorMessage(err, t("notificationBell.error.load")) });
    }
  }, [t, countEpoch, wsReady]);

  useEffect(() => {
    if (isOpen || wsReady || (!wsConnected && refreshIntervalSeconds <= 0)) return;
    if (document.hidden) {
      // Polling already catches visibility changes. Manual mode needs one chance to recover a missing frame.
      if (refreshIntervalSeconds > 0) return;
      const onVisible = () => {
        if (document.hidden) return;
        document.removeEventListener("visibilitychange", onVisible);
        void fetchUnread();
      };
      document.addEventListener("visibilitychange", onVisible);
      return () => document.removeEventListener("visibilitychange", onVisible);
    }
    const timer = window.setTimeout(() => { void fetchUnread(); }, 0);
    return () => window.clearTimeout(timer);
  }, [fetchUnread, isOpen, wsReady, wsConnected, refreshIntervalSeconds]);
  useVisibilityInterval(
    () => { void (isOpen ? fetchList() : fetchUnread()); },
    !wsReady && refreshIntervalSeconds > 0 ? refreshIntervalSeconds * 1000 : null,
  );

  const { addToast } = useToast();
  const announced = useRef(new Set(lastNotification ? [lastNotification.id] : []));
  useEffect(() => {
    if (!lastNotification || announced.current.has(lastNotification.id)) return;
    const ids = announced.current;
    ids.add(lastNotification.id);
    if (ids.size > 100) ids.delete(ids.values().next().value!);
    const preferences = readUserPreferencesCache() ?? defaultUserPreferences;
    if (!preferences.notificationsEnabled) return;
    if (onAiPage && SHOWN_ON_AI_CARD.has(lastNotification.messageCode ?? "")) return;
    if (resultOnThisPage(lastNotification.messageCode, lastNotification.messageParams)) return;
    const { title, message } = localizeNotification(lastNotification, t);
    if (!isOpen) addToast("info", title || message);
    if (preferences.notificationSound) playNotificationSound();
  }, [lastNotification, t, addToast, isOpen, onAiPage]);

  useEffect(() => {
    if (lastNotification) {
      // Prepend to the local list. The row is in the database before it is pushed, so a list loaded in
      // between already has it, with its customer.
      // eslint-disable-next-line react-hooks/set-state-in-effect -- a pushed notification joins the list
      setNotifications((prev) => {
        if (prev.some((notification) => notification.id === lastNotification.id)) return prev;
        // Good news arrives read and stands below what is not.
        const read = prev.findIndex((notification) => notification.isRead);
        const at = !lastNotification.isRead ? 0 : read === -1 ? prev.length : read;
        return [...prev.slice(0, at), {
        id: lastNotification.id,
        type: "system",
        title: lastNotification.title,
        message: lastNotification.message,
        messageCode: lastNotification.messageCode,
        messageParams: lastNotification.messageParams,
        isRead: lastNotification.isRead ?? false,
        actionUrl: lastNotification.actionUrl ?? null,
        teamId: lastNotification.teamId ?? null,
        createdAt: lastNotification.createdAt,
        }, ...prev.slice(at)].slice(0, 50);
      });
    }
  }, [lastNotification]);


  useDismiss({
    open: isOpen,
    refs: [panelRef, popoverRef],
    onDismiss: (reason) => {
      setIsOpen(false);
      if (reason === "escape") panelRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    },
  });

  // Recompute portal position when open, and on resize/scroll
  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePopoverPosition();
    const onChange = () => updatePopoverPosition();
    window.addEventListener("resize", onChange);
    window.addEventListener("scroll", onChange, true);
    return () => {
      window.removeEventListener("resize", onChange);
      window.removeEventListener("scroll", onChange, true);
    };
  }, [isOpen, updatePopoverPosition]);

  const positioned = popoverPos !== null;
  useLayoutEffect(() => {
    if (isOpen && positioned) headingRef.current?.focus({ preventScroll: true });
  }, [isOpen, positioned]);

  const togglePanel = async () => {
    // Decided from what is shown, not inside the state updater: React may
    // run that later, and a panel opened again then showed the list from
    // the first opening without asking for a new one.
    const willOpen = !isOpen;
    setIsOpen(willOpen);
    if (willOpen) {
      setNowMs(Date.now());
      await fetchList();
    }
  };

  const markRead = async (id?: string) => {
    if (id && pendingSingleReads.current.has(id)) return;
    if (id) pendingSingleReads.current.add(id);
    setFeedback(null);
    try {
      const body = id ? { action: "markAsRead", notificationId: id } : { markAllAsRead: true };
      await api.patch("/api/notifications", body, { keepalive: Boolean(id) });
      ++listRequest.current;
      if (hasLoaded.current) setListState("ready");
      else void fetchList();
      ++countRequest.current;
      if (!wsReady) setFallback(prev => ({ epoch: countEpoch, count: id ? Math.max(0, (prev?.epoch === countEpoch ? prev.count : unreadCount) - 1) : 0 }));
      setNotifications(prev => prev.map(n => !id || n.id === id ? { ...n, isRead: true } : n));
    } catch (err) {
      setFeedback({ type: "error", message: getErrorMessage(err, t(id ? "notificationsPage.error.markOneFailed" : "notificationBell.error.markAll")) });
    } finally {
      if (id) pendingSingleReads.current.delete(id);
    }
  };

  // On a phone the panel covers the page a notice leads to. A link opened in another tab leaves it as it is.
  const leavePanel = (event: MouseEvent) => {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) setIsOpen(false);
  };

  const notificationLabel = t("notificationBell.title");
  const realtimeLabel = t("notificationBell.realtime");
  const manualLabel = t("notificationBell.manual");
  const pollingPrefix = t("notificationBell.polling");
  const markAllReadLabel = t("notificationBell.markAllRead");
  const emptyLabel = t("notificationBell.empty");
  const recentListLabel = t("notificationBell.recentList");
  const viewAllLabel = t("notificationBell.viewAll");

  return (
    <div className="relative" ref={panelRef}>
      <button
        ref={buttonRef}
        type="button"
        onClick={togglePanel}
        className="relative flex h-9 w-9 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        aria-label={notificationLabel}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls="notification-popover"
      >
        <IconBell size={18} />
        {effectiveUnread > 0 && (
          <span className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--color-danger-action)] px-1 text-[10px] font-semibold leading-none text-white ring-2 ring-[var(--background)]">
            {effectiveUnread > 99 ? "99+" : effectiveUnread}
          </span>
        )}
        {/* WS connection indicator */}
        {wsConnected && (
          <span className="absolute bottom-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--success)] ring-2 ring-[var(--background)]" title={t("notificationBell.liveConnection")} />
        )}
      </button>

      {isOpen && typeof document !== "undefined" && createPortal(
        <div
          ref={popoverRef}
          id="notification-popover"
          role="dialog"
          aria-modal="false"
          aria-labelledby="notification-popover-title"
          style={{
            position: "fixed",
            left: popoverPos ? `${popoverPos.left}px` : "0px",
            top: popoverPos?.top !== undefined ? `${popoverPos.top}px` : "auto",
            bottom: popoverPos?.bottom !== undefined ? `${popoverPos.bottom}px` : "auto",
            maxHeight: popoverPos ? `${popoverPos.maxHeight}px` : "60vh",
            visibility: popoverPos ? "visible" : "hidden",
          }}
          data-popover
          className="w-[min(22rem,calc(100vw-1rem))] overflow-y-auto p-0"
          >
          <div className="sticky top-0 flex items-center justify-between border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--modal-bg)_92%,transparent)] px-4 py-3 backdrop-blur">
            <h2 id="notification-popover-title" ref={headingRef} tabIndex={-1} className="ui-title-group">{notificationLabel}</h2>
            <div className="flex items-center gap-2">
              {wsConnected ? (
                <span className="text-xs text-[var(--success)]">{realtimeLabel}</span>
              ) : refreshIntervalSeconds <= 0 ? (
                <span className="text-xs text-[var(--text-muted)]">{manualLabel}</span>
              ) : (
                <span className="text-xs text-[var(--text-muted)]">{pollingPrefix} {getRefreshIntervalLabel(refreshIntervalSeconds, t)}</span>
              )}
              {effectiveUnread > 0 && (
                <button type="button" onClick={() => void markRead()} className="text-xs font-medium text-[var(--accent)] transition hover:text-[var(--accent-hover)]">
                  {markAllReadLabel}
                </button>
              )}
              <button type="button" className="min-h-11 min-w-11 text-sm" onClick={() => { setIsOpen(false); buttonRef.current?.focus(); }}>{t("common.close")}</button>
            </div>
          </div>
          {feedback && (
            <div role="alert" data-tone="danger" className="border-b border-[var(--danger-border)] px-4 py-2 text-xs text-[var(--danger)]">
              {feedback.message}
              {listState === "error" && <button type="button" className="ml-2 underline" onClick={() => void fetchList()}>{t("common.retry")}</button>}
            </div>
          )}
          {(listState === "loading" || listState === "refreshing") && <p role="status" className="px-4 py-2 text-xs">{t("common.loading")}</p>}
          {notifications.length === 0 && listState === "ready" && !feedback ? (
            <div className="px-4 py-10 text-center text-xs text-[var(--text-muted)]">{emptyLabel}</div>
          ) : notifications.length > 0 ? (
            <ul className="divide-y divide-[var(--border-subtle)]" aria-label={recentListLabel}>
              {notifications.slice(0, 10).map((n) => {
                const text = localizeNotification(n, t);
                return (
                <li key={n.id}>
                  <Link
                    href={getSafeNotificationActionUrl(n.actionUrl)}
                    data-scope-switch-link={wouldSwitch(n) ? "true" : undefined}
                    onClick={event => {
                      if (!n.isRead) void markRead(n.id);
                      leavePanel(event);
                      onOpen(n)(event);
                    }}
                    className={`block px-4 py-3 transition hover:bg-[var(--surface-hover)] ${n.isRead ? "opacity-70" : "bg-[color-mix(in_srgb,var(--accent-bg)_35%,transparent)]"}`}
                  >
                    <div className="flex items-center gap-2">
                      {!n.isRead && <div className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" aria-hidden="true" />}
                      <span className={`text-xs font-medium truncate ${n.isRead ? "text-[var(--text-secondary)]" : "text-[var(--text-primary)]"}`}>{text.title}</span>
                      </div>
                      <p className="mt-1 text-xs text-[var(--text-muted)] truncate">{text.message}</p>
                      <div className="mt-1 flex items-center gap-2 text-xs text-[var(--text-muted)]">
                        <span>{formatNotificationTimeAgo(n.createdAt, nowMs, t, locale)}</span>
                        {showCustomer && n.team?.name ? <span className="truncate">{t("notificationsPage.customer", { name: n.team.name })}</span> : null}
                      </div>
                  </Link>
                </li>
                );
              })}
            </ul>
          ) : null}
          <div className="sticky bottom-0 border-t border-[var(--border)] bg-[color-mix(in_srgb,var(--modal-bg)_94%,transparent)] backdrop-blur">
            <Link href="/notifications" onClick={leavePanel} className="block px-4 py-2.5 text-center text-xs font-medium text-[var(--accent)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--accent-hover)]">
              {viewAllLabel}
            </Link>
          </div>
        </div>,
        document.body
      )}
      {switchDialog}
    </div>
  );
}
