"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { useToast } from "@/components/toast-provider";
import { FormField, Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { ArrowLeft } from "@/components/icons";
import { CountBadge } from "@/components/page-shell";
import { registerActiveWork } from "@/lib/forms/active-work-guard";
import { commandRequestHref } from "@/lib/ui/deep-links";
import { linkTargetId, TicketLinkPicker, type TicketLinkCandidate } from "./ticket-link-picker";

export interface TicketUser { id: string; username: string; displayName: string | null; }
export interface TicketComment { id: string; body: string; createdAt: string; author: TicketUser; }
export interface Ticket {
  nextCursor?: string | null;
  id: string; title: string; description: string; status: string; priority: string;
  createdBy: string; assigneeId: string | null; createdAt: string; updatedAt: string; closedAt: string | null;
  slaDueAt?: string | null;
  relatedServerId?: string | null;
  relatedCommandId?: string | null;
  creator: TicketUser; assignee: TicketUser | null; comments: TicketComment[];
}

type TimelineEvent = {
  id: string;
  at: string;
  type: string;
  title: string;
  detail?: string | null;
  actor?: string | null;
  meta?: Record<string, unknown> | null;
};

const SLA_BREACH_REASON = /^SLA breach: due (\S+)$/;

type TimelineResponse = {
  nextCursor?: string | null;
  events: TimelineEvent[];
  related: {
    server: { id: string; name: string; host: string } | null;
    command: { id: string; title: string; command: string; status: string; createdAt: string } | null;
    reverseTickets: Array<{ id: string; title: string; status: string }>;
  };
};

interface TicketDetailClientProps {
  initial: Ticket;
  canManage: boolean;
  users?: TicketUser[];
  userSearch?: string;
  userPage?: number;
  moreUsers?: boolean;
}

const STATUS_TONE: Record<string, StatusTone> = {
  OPEN: "accent",
  IN_PROGRESS: "warning",
  RESOLVED: "success",
  CLOSED: "neutral",
};
const PRIORITY_TONE: Record<string, string> = {
  LOW: "text-[var(--text-secondary)]", NORMAL: "text-[var(--text-secondary)]", HIGH: "text-[var(--warning)]", URGENT: "text-[var(--danger)]",
};

function statusLabel(t: (k: string, vars?: Record<string, string | number>) => string, status: string): string {
  return t(`ticketsDetail.status.${status}`);
}
function priorityLabel(t: (k: string, vars?: Record<string, string | number>) => string, priority: string): string {
  return t(`ticketsDetail.priority.${priority}`);
}

const PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;

const TRANSITIONS: Record<string, string[]> = {
  OPEN: ["IN_PROGRESS"],
  IN_PROGRESS: ["RESOLVED", "OPEN"],
  RESOLVED: ["CLOSED", "IN_PROGRESS"],
  CLOSED: ["OPEN"],
};

/** A comment an ITSM system sent is stored with this English mark in front; the page shows a badge instead. */
const ITSM_INBOUND_PREFIX = "[ITSM inbound] ";

function splitItsmInbound(body: string): { fromItsm: boolean; body: string } {
  return body.startsWith(ITSM_INBOUND_PREFIX) ? { fromItsm: true, body: body.slice(ITSM_INBOUND_PREFIX.length) } : { fromItsm: false, body };
}

export function TicketDetailClient({ initial, canManage, users = [], userSearch = "", userPage = 1, moreUsers = false }: TicketDetailClientProps) {
  const { t, locale } = useI18n();
  const [ticket, setTicket] = useState(initial);
  const [comment, setComment] = useState("");
  const [commentError, setCommentError] = useState<string | null>(null);
  const [assigneeFilter, setAssigneeFilter] = useState(userSearch);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [saving, setSaving] = useState(false);
  const { addToast } = useToast();

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!comment.trim()) return;
    return registerActiveWork("dirtyForm", 1);
  }, [comment]);

  const filteredUsers = useMemo(() => {
    const needle = assigneeFilter.trim().toLowerCase();
    if (!needle) return users;
    return users.filter(
      (u) =>
        u.username.toLowerCase().includes(needle) ||
        (u.displayName ?? "").toLowerCase().includes(needle),
    );
  }, [users, assigneeFilter]);

  const slaBadge = useMemo(() => {
    if (!ticket.slaDueAt || ticket.status === "CLOSED" || ticket.status === "RESOLVED") return null;
    const dueMs = Date.parse(ticket.slaDueAt);
    if (Number.isNaN(dueMs)) return null;
    const remaining = dueMs - nowMs;
    if (remaining <= 0) return { key: "ticketsPage.sla.breached", tone: "danger" as StatusTone };
    if (remaining <= 60 * 60 * 1000) return { key: "ticketsPage.sla.warning", tone: "warning" as StatusTone };
    return { key: "ticketsPage.sla.ok", tone: "success" as StatusTone };
  }, [ticket.slaDueAt, ticket.status, nowMs]);
  // What an action was refused for is a toast, in view wherever on the page it was started: the one notice
  // these shared sat between the status buttons and the comments, two cards below the assignee it spoke of.
  const reportFailure = useCallback((message: string) => addToast("error", message), [addToast]);
  // Why the related objects and the timeline, which come from one request, could not be read.
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const [assigneeId, setAssigneeId] = useState(initial.assigneeId ?? "");
  const [timeline, setTimeline] = useState<TimelineResponse | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [commentsLoading, setCommentsLoading] = useState(false);
  const [commandIdInput, setCommandIdInput] = useState(initial.relatedCommandId ?? "");
  const [serverIdInput, setServerIdInput] = useState(initial.relatedServerId ?? "");
  // What was picked in the search below each box (S4-8); the typed text is sent as an id when nothing is.
  const [commandPick, setCommandPick] = useState<TicketLinkCandidate | null>(null);
  const [serverPick, setServerPick] = useState<TicketLinkCandidate | null>(null);
  const commandTarget = linkTargetId(commandPick, commandIdInput);
  const serverTarget = linkTargetId(serverPick, serverIdInput);

  // Bumped by every timeline the page shows: a read that started before a
  // newer one (or before a saved link) must not put the older state back.
  const timelineVersion = useRef(0);

  const loadTimeline = useCallback(async (opts?: { isStale?: () => boolean; cursor?: string }) => {
    const version = ++timelineVersion.current;
    const stale = () => Boolean(opts?.isStale?.()) || version !== timelineVersion.current;
    setTimelineLoading(true);
    setTimelineError(null);
    try {
      const data = await csrfFetch<TimelineResponse>(`/api/tickets/${ticket.id}/timeline${opts?.cursor ? `?cursor=${encodeURIComponent(opts.cursor)}` : ""}`);
      if (stale()) return;
      setTimeline(prev => opts?.cursor && prev ? { ...data, events: [...data.events, ...prev.events].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)) } : data);
      // The linked objects by name, as the pickers show them; the link keeps their ids.
      if (data.related.command) {
        setCommandIdInput(data.related.command.title || data.related.command.id);
        setCommandPick({ id: data.related.command.id, label: data.related.command.title, detail: data.related.command.status });
      }
      if (data.related.server) {
        setServerIdInput(data.related.server.name);
        setServerPick({ id: data.related.server.id, label: data.related.server.name, detail: data.related.server.host });
      }
    } catch (e: unknown) {
      if (stale()) return;
      setTimelineError(getErrorMessage(e, t("ticketsDetail.error.timelineFailed")));
    } finally {
      if (!stale()) setTimelineLoading(false);
    }
  }, [ticket.id, t]);

  const loadEarlierComments = async (cursor: string) => {
    setCommentsLoading(true);
    try {
      const data = await csrfFetch<{ ticket: Ticket }>(`/api/tickets/${ticket.id}?cursor=${encodeURIComponent(cursor)}`);
      setTicket(prev => prev.nextCursor !== cursor ? prev : { ...prev, comments: [...data.ticket.comments, ...prev.comments], nextCursor: data.ticket.nextCursor });
    } catch (e) { reportFailure(getErrorMessage(e, t("common.requestFailed"))); }
    finally { setCommentsLoading(false); }
  };

  useEffect(() => {
    let cancelled = false;
    void loadTimeline({ isStale: () => cancelled });
    return () => {
      cancelled = true;
    };
  }, [loadTimeline]);

  const updateAssignee = async (newAssigneeId: string) => {
    const previousAssigneeId = assigneeId;
    setAssigneeId(newAssigneeId);
    setSaving(true);
    try {
      const data = await csrfFetch<{ ticket: Ticket }>(`/api/tickets/${ticket.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assigneeId: newAssigneeId || null }),
      });
      setTicket((prev) => ({ ...prev, ...data.ticket }));
      setAssigneeId(data.ticket.assigneeId ?? "");
    } catch (e: unknown) {
      setAssigneeId(previousAssigneeId);
      reportFailure(getErrorMessage(e, t("ticketsDetail.error.assignFailed")));
    }
    finally { setSaving(false); }
  };

  const updatePriority = async (newPriority: string) => {
    if (newPriority === ticket.priority) return;
    setSaving(true);
    try {
      const data = await csrfFetch<{ ticket: Ticket }>(`/api/tickets/${ticket.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ priority: newPriority }),
      });
      // The answer carries the new SLA deadline: it restarts with the priority.
      setTicket((prev) => ({ ...prev, ...data.ticket }));
      addToast("success", t("ticketsDetail.priorityUpdated", { priority: priorityLabel(t, data.ticket.priority) }));
      await loadTimeline();
    } catch (e: unknown) { reportFailure(getErrorMessage(e, t("ticketsDetail.error.priorityFailed"))); }
    finally { setSaving(false); }
  };

  const updateStatus = async (newStatus: string) => {
    setSaving(true);
    try {
      const data = await csrfFetch<{ ticket: Ticket }>(`/api/tickets/${ticket.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: newStatus }),
      });
      setTicket((prev) => ({ ...prev, ...data.ticket }));
      await loadTimeline();
    } catch (e: unknown) { reportFailure(getErrorMessage(e, t("ticketsDetail.error.updateFailed"))); }
    finally { setSaving(false); }
  };

  const addComment = async () => {
    const submitted = comment.trim();
    if (!submitted) return;
    setSaving(true);
    setCommentError(null);
    try {
      const data = await csrfFetch<{ comment: TicketComment }>(`/api/tickets/${ticket.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: submitted }),
      });
      setTicket((prev) => ({
        ...prev,
        comments: [...prev.comments, data.comment],
        updatedAt: new Date().toISOString(),
      }));
      // Only what was sent: the box stays editable while sending, and a next
      // draft typed meanwhile is the user's, not part of this comment.
      setComment((current) => (current.trim() === submitted ? "" : current));
      await loadTimeline();
    } catch (e: unknown) { setCommentError(getErrorMessage(e, t("ticketsDetail.error.replyFailed"))); }
    finally { setSaving(false); }
  };

  const runLink = async (body: Record<string, unknown>) => {
    setSaving(true);
    try {
      const data = await csrfFetch<TimelineResponse>(`/api/tickets/${ticket.id}/timeline`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      timelineVersion.current += 1;
      setTimeline(data);
      setTimelineLoading(false);
      setTimelineError(null);
      setTicket((prev) => ({
        ...prev,
        relatedCommandId: data.related.command?.id ?? null,
        relatedServerId: data.related.server?.id ?? null,
      }));
    } catch (e: unknown) {
      reportFailure(getErrorMessage(e, t("ticketsDetail.error.linkFailed")));
    } finally {
      setSaving(false);
    }
  };

  const eventTypeLabel = (type: string) => {
    const key = `ticketsDetail.event.${type}`;
    const translated = t(key);
    return translated === key ? type : translated;
  };
  const codeLabel = (prefix: "status" | "priority", code: unknown) => {
    if (typeof code !== "string" || !code) return "";
    const key = `ticketsDetail.${prefix}.${code}`;
    const translated = t(key);
    return translated === key ? code : translated;
  };
  // The API ships English titles for machine consumers; the page builds its
  // own localized headline from the event type and metadata so a zh reader
  // never sees "Status OPEN → OPEN" or a raw server id.
  const eventTitle = (ev: TimelineEvent): string | null => {
    const meta = ev.meta ?? {};
    switch (ev.type) {
      case "ticket.created":
        return null;
      case "ticket.comment":
        return null;
      case "ticket.closed":
        return t("ticketsDetail.event.ticket.closed");
      case "ticket.linked_server":
        return t("ticketsDetail.timeline.linkedServer", {
          name: timeline?.related.server?.name ?? ev.detail ?? "",
        });
      case "ticket.status": {
        if (meta.fromStatus !== meta.toStatus && meta.toStatus) {
          return t("ticketsDetail.timeline.statusChanged", {
            from: codeLabel("status", meta.fromStatus),
            to: codeLabel("status", meta.toStatus),
          });
        }
        if (meta.fromPriority !== meta.toPriority && meta.toPriority) {
          return t("ticketsDetail.timeline.priorityChanged", {
            from: codeLabel("priority", meta.fromPriority),
            to: codeLabel("priority", meta.toPriority),
          });
        }
        return t("ticketsDetail.event.ticket.status");
      }
      case "command.created":
        return t("ticketsDetail.timeline.commandRequest", {
          title: timeline?.related.command?.title ?? ev.title.replace(/^Command request: /, ""),
        });
      case "command.approval":
        return t(meta.approved ? "ticketsDetail.timeline.commandApproved" : "ticketsDetail.timeline.commandRejected");
      case "command.execution":
        return t("ticketsDetail.event.command.execution");
      default:
        return ev.title;
    }
  };
  const eventDetail = (ev: TimelineEvent): string | null => {
    if (!ev.detail) return null;
    if (ev.type === "ticket.linked_server") return null;
    const sla = SLA_BREACH_REASON.exec(ev.detail);
    if (sla) {
      const due = Date.parse(sla[1]!);
      return t("ticketsDetail.timeline.slaBreach", {
        due: Number.isNaN(due) ? sla[1]! : formatDateTime(new Date(due).toISOString(), locale),
      });
    }
    return ev.detail;
  };

  return (
    <div className="space-y-5">
      <Link href="/tickets" className="inline-flex items-center gap-1 text-xs font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]">
        <ArrowLeft size={14} aria-hidden />
        {t("ticketsDetail.backToList")}
      </Link>

      <div data-card className="p-5 sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h2 className="ui-title-section">{ticket.title}</h2>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <StatusBadge tone={STATUS_TONE[ticket.status] ?? "neutral"} size="md">
                {statusLabel(t, ticket.status)}
              </StatusBadge>
              <span className={`text-xs font-semibold ${PRIORITY_TONE[ticket.priority] ?? ""}`}>
                {priorityLabel(t, ticket.priority)}
              </span>
              {slaBadge ? (
                <StatusBadge tone={slaBadge.tone} size="sm">
                  {t(slaBadge.key)}
                </StatusBadge>
              ) : null}
              {ticket.slaDueAt ? (
                <span className="text-xs text-[var(--text-muted)]">
                  {t("ticketsPage.sla.due", { time: formatDateTime(ticket.slaDueAt, locale) })}
                </span>
              ) : null}
            </div>
          </div>
          <div className="text-left text-xs text-[var(--text-muted)] sm:text-right">
            <p>{t("ticketsDetail.createdAt", { time: formatDateTime(ticket.createdAt, locale) })}</p>
            <p>{t("ticketsDetail.updatedAt", { time: formatDateTime(ticket.updatedAt, locale) })}</p>
            {ticket.closedAt && <p>{t("ticketsDetail.closedAt", { time: formatDateTime(ticket.closedAt, locale) })}</p>}
          </div>
        </div>

        <div data-inset className="mt-4 p-4">
          <p className="whitespace-pre-wrap text-sm leading-6 text-[var(--text-secondary)]">{ticket.description}</p>
        </div>

        <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--text-muted)]">
          <span>{t("ticketsDetail.creator", { name: ticket.creator.displayName || ticket.creator.username })}</span>
          {ticket.assignee && <span>{t("ticketsDetail.assignee", { name: ticket.assignee.displayName || ticket.assignee.username })}</span>}
        </div>

        {canManage && (
          <div className="mt-4 max-w-sm space-y-2.5">
            {(users.length > 0 || Boolean(userSearch)) && (
              <div className="flex items-center gap-2">
                <input
                  type="search"
                  value={assigneeFilter}
                  onChange={(e) => setAssigneeFilter(e.target.value)}
                  aria-label={t("ticketsDetail.assigneeSearch")}
                  placeholder={t("ticketsDetail.assigneeSearchPlaceholder")}
                  className={UI_INPUT}
                />
                {(moreUsers || userPage > 1 || Boolean(userSearch)) && assigneeFilter.trim() !== userSearch.trim() ? (
                  <ButtonLink
                    size="sm"
                    variant="secondary"
                    href={assigneeFilter.trim() ? `?q=${encodeURIComponent(assigneeFilter.trim())}&usersPage=1` : `?usersPage=1`}
                  >
                    {t("common.search")}
                  </ButtonLink>
                ) : null}
                {assigneeFilter ? (
                  userSearch ? (
                    <ButtonLink size="sm" variant="ghost" href="?usersPage=1">
                      {t("common.clear")}
                    </ButtonLink>
                  ) : (
                    <ActionButton size="sm" variant="ghost" onClick={() => setAssigneeFilter("")}>
                      {t("common.clear")}
                    </ActionButton>
                  )
                ) : null}
              </div>
            )}
            <FormField label={t("ticketsDetail.assignTo")} htmlFor="ticket-assignee">
            <select
              id="ticket-assignee"
              value={assigneeId}
              onChange={(e) => { void updateAssignee(e.target.value); }}
              disabled={saving}
              aria-label={t("ticketsDetail.assignAria")}
              className={UI_INPUT}
            >
              <option value="">{t("ticketsDetail.unassigned")}</option>
              {ticket.assignee && !filteredUsers.some(user => user.id === ticket.assignee?.id) && <option value={ticket.assignee.id}>{ticket.assignee.displayName || ticket.assignee.username}</option>}
              {filteredUsers.map((u) => (
                <option key={u.id} value={u.id}>{u.displayName || u.username}</option>
              ))}
            </select>
            </FormField>
            {(userPage > 1 || moreUsers) && (
              <div className="flex gap-3 text-xs">
                {userPage > 1 && <Link href={`?q=${encodeURIComponent(userSearch)}&usersPage=${userPage - 1}`} className="text-[var(--accent)] hover:underline">{t("common.pagination.previous")}</Link>}
                {moreUsers && <Link href={`?q=${encodeURIComponent(userSearch)}&usersPage=${userPage + 1}`} className="text-[var(--accent)] hover:underline">{t("common.pagination.next")}</Link>}
              </div>
            )}
            <FormField label={t("ticketsDetail.priorityLabel")} htmlFor="ticket-priority" hint={t("ticketsDetail.priorityHint")}>
              <select
                id="ticket-priority"
                value={ticket.priority}
                onChange={(e) => { void updatePriority(e.target.value); }}
                disabled={saving}
                className={UI_INPUT}
              >
                {/* A priority this page has no name for (an older import) stays selectable as itself. */}
                {!PRIORITIES.some((p) => p === ticket.priority) && <option value={ticket.priority}>{ticket.priority}</option>}
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>{priorityLabel(t, p)}</option>
                ))}
              </select>
            </FormField>
          </div>
        )}
      </div>

      {/* Nothing is known about the related objects or the events: say why, where both would be, instead of
          "not linked" twice and "no events" over a reason three cards further down. */}
      {timelineError ? (
        <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void loadTimeline() }}>{timelineError}</Notice>
      ) : null}

      {/* Related objects + link controls */}
      <div data-card className="p-5">
        <h3 className="ui-title-group mb-1">{t("ticketsDetail.relatedTitle")}</h3>
        <p className="mb-3 text-xs text-[var(--text-muted)]">{t("ticketsDetail.relatedDesc")}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div data-inset className="p-3 text-xs">
            <div className="font-medium text-[var(--text-primary)]">{t("ticketsDetail.relatedCommand")}</div>
            {timeline?.related.command ? (
              <div className="mt-1 space-y-1 text-[var(--text-secondary)]">
                <div>{timeline.related.command.title} · {getDomainStatusLabel(t, timeline.related.command.status)}</div>
                <code className="block break-all text-xs opacity-80">{timeline.related.command.command}</code>
                {/* Durable deep link to the approvals page so older completed commands resolve directly. */}
                <Link href={commandRequestHref(timeline.related.command.id)} className="text-[var(--accent)] underline-offset-2 hover:underline">
                  {t("ticketsDetail.openCommand")}
                </Link>
              </div>
            ) : timeline ? (
              <div className="mt-1 text-[var(--text-muted)]">{t("ticketsDetail.relatedNone")}</div>
            ) : null}
            {canManage && (
              <div className="mt-2 flex flex-wrap gap-2">
                <TicketLinkPicker
                  ticketId={ticket.id}
                  kind="command"
                  ariaLabel={t("ticketsDetail.commandIdPlaceholder")}
                  inputValue={commandIdInput}
                  onInputChange={(value) => { setCommandIdInput(value); setCommandPick(null); }}
                  onPick={(candidate) => { setCommandIdInput(candidate.label || candidate.id); setCommandPick(candidate); }}
                />
                <ActionButton size="sm" variant="outline"
                  disabled={saving || !commandTarget}
                  onClick={() => void runLink({ action: "link_command", commandRequestId: commandTarget })}>
                  {t("ticketsDetail.linkCommand")}
                </ActionButton>
                <ActionButton size="sm" variant="secondary"
                  disabled={saving || !timeline?.related.command}
                  onClick={() => void runLink({ action: "unlink_command" })}>
                  {t("ticketsDetail.unlinkCommand")}
                </ActionButton>
              </div>
            )}
          </div>
          <div data-inset className="p-3 text-xs">
            <div className="font-medium text-[var(--text-primary)]">{t("ticketsDetail.relatedServer")}</div>
            {timeline?.related.server ? (
              <div className="mt-1 space-y-1 text-[var(--text-secondary)]">
                <div>{timeline.related.server.name} ({timeline.related.server.host})</div>
                {/* The server list filtered to this server: it reads `query`, and never read `highlight`. */}
                <Link href={`/servers?query=${encodeURIComponent(timeline.related.server.name)}`} className="text-[var(--accent)] underline-offset-2 hover:underline">
                  {t("ticketsDetail.openServer")}
                </Link>
              </div>
            ) : timeline ? (
              <div className="mt-1 text-[var(--text-muted)]">{t("ticketsDetail.relatedNone")}</div>
            ) : null}
            {canManage && (
              <div className="mt-2 flex flex-wrap gap-2">
                <TicketLinkPicker
                  ticketId={ticket.id}
                  kind="server"
                  ariaLabel={t("ticketsDetail.serverIdPlaceholder")}
                  inputValue={serverIdInput}
                  onInputChange={(value) => { setServerIdInput(value); setServerPick(null); }}
                  onPick={(candidate) => { setServerIdInput(candidate.label || candidate.id); setServerPick(candidate); }}
                />
                <ActionButton size="sm" variant="outline"
                  disabled={saving || !serverTarget}
                  onClick={() => void runLink({ action: "link_server", serverId: serverTarget })}>
                  {t("ticketsDetail.linkServer")}
                </ActionButton>
                <ActionButton size="sm" variant="secondary"
                  disabled={saving || !timeline?.related.server}
                  onClick={() => void runLink({ action: "unlink_server" })}>
                  {t("ticketsDetail.unlinkServer")}
                </ActionButton>
              </div>
            )}
          </div>
        </div>
        {timeline?.related.reverseTickets && timeline.related.reverseTickets.length > 0 && (
          <div className="mt-3 text-xs">
            <div className="mb-1 font-medium text-[var(--text-primary)]">{t("ticketsDetail.reverseTickets")}</div>
            <ul className="space-y-1">
              {timeline.related.reverseTickets.map((rt) => (
                <li key={rt.id}>
                  <Link href={`/tickets/${rt.id}`} className="text-[var(--accent)] underline-offset-2 hover:underline">
                    {rt.title} · {statusLabel(t, rt.status)}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* Timeline */}
      <div data-card className="p-5">
        <h3 className="ui-title-group mb-1">{t("ticketsDetail.timelineTitle")}</h3>
        <p className="mb-3 text-xs text-[var(--text-muted)]">{t("ticketsDetail.timelineDesc")}</p>
        {timeline?.nextCursor && <ActionButton size="sm" disabled={timelineLoading} onClick={() => void loadTimeline({ cursor: timeline.nextCursor! })}>{t("ticketsDetail.loadEarlier")}</ActionButton>}
        {timelineLoading ? (
          <p className="text-sm text-[var(--text-muted)]">{t("ticketsDetail.timelineLoading")}</p>
        ) : !timeline ? null : timeline.events.length === 0 ? (
          <p className="text-sm text-[var(--text-muted)]">{t("ticketsDetail.timelineEmpty")}</p>
        ) : (
          <ol className="relative space-y-0 border-l border-[var(--border-subtle)] pl-4">
            {timeline.events.map((ev) => (
              <li key={ev.id} className="relative pb-4">
                <span className="absolute -left-[1.3rem] top-1.5 h-2.5 w-2.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-bg)]" />
                <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
                  <span>{formatDateTime(ev.at, locale)}</span>
                  <span className="rounded-full border border-[var(--border)] px-1.5 py-0.5">
                    {eventTypeLabel(ev.type)}
                  </span>
                  {ev.actor && <span>{ev.actor}</span>}
                </div>
                {(() => {
                  // Not the words of the chip beside it over again ("工单关闭" · "工单关闭").
                  const headline = eventTitle(ev);
                  const title = headline === eventTypeLabel(ev.type) ? null : headline;
                  const detail = eventDetail(ev);
                  return (
                    <>
                      {title && <div className="mt-0.5 text-sm font-medium text-[var(--text-primary)]">{title}</div>}
                      {detail && (
                        <pre className={`${title ? "mt-1" : "mt-0.5"} whitespace-pre-wrap font-sans text-xs ${title ? "text-[var(--text-secondary)]" : "text-[var(--text-primary)]"}`}>{detail}</pre>
                      )}
                    </>
                  );
                })()}
              </li>
            ))}
          </ol>
        )}
      </div>

      {canManage && (TRANSITIONS[ticket.status]?.length ?? 0) > 0 && (
        <div data-card className="p-5">
          <h3 className="ui-title-group mb-3">{t("ticketsDetail.transitionsTitle")}</h3>
          <div className="flex flex-wrap gap-2">
            {TRANSITIONS[ticket.status]!.map((s) => (
              <ActionButton key={s} variant="secondary" onClick={() => void updateStatus(s)} disabled={saving}>
                {t("ticketsDetail.transitionTo", { status: statusLabel(t, s) })}
              </ActionButton>
            ))}
          </div>
        </div>
      )}

      <div data-card className="p-5">
        <div className="mb-4 flex items-center gap-2">
          <h3 className="ui-title-group">{t("ticketsDetail.commentsTitle")}</h3>
          <CountBadge>{ticket.comments.length}</CountBadge>
        </div>
        {ticket.nextCursor && <ActionButton size="sm" disabled={commentsLoading} onClick={() => void loadEarlierComments(ticket.nextCursor!)}>{t("ticketsDetail.loadEarlier")}</ActionButton>}
        {ticket.comments.length === 0 ? (
          <p className="text-sm text-[var(--text-muted)]">{t("ticketsDetail.commentsEmpty")}</p>
        ) : (
          <div className="space-y-3">
            {ticket.comments.map((c) => {
              const inbound = splitItsmInbound(c.body);
              return (
                <div key={c.id} data-inset className="p-4">
                  <div className="mb-2 flex items-center justify-between gap-3">
                    <span className="flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
                      {c.author.displayName || c.author.username}
                      {inbound.fromItsm ? <StatusBadge tone="info">{t("ticketsDetail.comment.fromItsm")}</StatusBadge> : null}
                    </span>
                    <span className="text-xs text-[var(--text-muted)]">{formatDateTime(c.createdAt, locale)}</span>
                  </div>
                  <p className="whitespace-pre-wrap text-sm leading-6 text-[var(--text-secondary)]">{inbound.body}</p>
                </div>
              );
            })}
          </div>
        )}

        <div className="mt-4 space-y-2">
          <label htmlFor="ticketComment" className="sr-only">{t("ticketsDetail.commentAria")}</label>
          <textarea id="ticketComment" value={comment} onChange={(e) => { setComment(e.target.value); if (commentError) setCommentError(null); }} placeholder={t("ticketsDetail.commentPlaceholder")}
            rows={3}
            className={`${UI_INPUT} resize-none px-4 py-3`} />
          {commentError ? (
            <Notice tone="danger" compact onDismiss={() => setCommentError(null)} dismissLabel={t("common.close")}>
              {commentError}
            </Notice>
          ) : null}
          <ActionButton type="button" variant="primary" onClick={addComment} disabled={saving || !comment.trim()}>
            {saving ? t("ticketsDetail.commentSubmitting") : t("ticketsDetail.commentSubmit")}
          </ActionButton>
        </div>
      </div>
    </div>
  );
}
