"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";

import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { useToast } from "@/components/toast-provider";
import { FormField, Notice } from "@/components/ui-primitives";
import { UI_INPUT } from "@/lib/ui/classes";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { ArrowLeft } from "@/components/icons";
import { TicketComments } from "./ticket-comments";
import { PriorityBadge } from "../priority-badge";
import { TicketCustomer } from "../ticket-customer";
import type { TicketLinkCandidate } from "./ticket-link-picker";
import { TicketRelatedObjects } from "./ticket-related-objects";
import { TicketTimeline, type TimelineResponse } from "./ticket-timeline";

export interface TicketUser { id: string; username: string; displayName: string | null; }
export interface TicketComment { id: string; body: string; createdAt: string; author: TicketUser; }
export interface Ticket {
  customerName?: string | null;
  nextCursor?: string | null;
  id: string; title: string; description: string; status: string; priority: string;
  createdBy: string; assigneeId: string | null; createdAt: string; updatedAt: string; closedAt: string | null;
  slaDueAt?: string | null;
  relatedServerId?: string | null;
  relatedCommandId?: string | null;
  creator: TicketUser; assignee: TicketUser | null; comments: TicketComment[];
}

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

function statusLabel(t: (k: string, vars?: Record<string, string | number>) => string, status: string): string {
  return t(`ticketsDetail.status.${status}`);
}
function priorityLabel(t: (k: string, vars?: Record<string, string | number>) => string, priority: string): string {
  return t(`ticketsDetail.priority.${priority}`);
}

const PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;

/**
 * A choice that a button beside it saves. Saved at once, walking over the options with the arrow keys or the wheel
 * assigned the ticket to everybody on the way, and each of them was told.
 */
function SelectToApply({ id, value, onApply, disabled, label, children }: {
  id: string;
  value: string;
  onApply: (value: string) => void;
  disabled: boolean;
  label?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [choice, setChoice] = useState({ of: value, chosen: value });
  const chosen = choice.of === value ? choice.chosen : value;
  return (
    <div className="flex items-center gap-2">
      <select id={id} value={chosen} onChange={(event) => setChoice({ of: value, chosen: event.target.value })} disabled={disabled} aria-label={label} className={UI_INPUT}>
        {children}
      </select>
      {chosen === value ? null : <ActionButton size="sm" variant="primary" disabled={disabled} onClick={() => onApply(chosen)}>{t("common.apply")}</ActionButton>}
    </div>
  );
}

const TRANSITIONS: Record<string, string[]> = {
  OPEN: ["IN_PROGRESS"],
  IN_PROGRESS: ["RESOLVED", "OPEN"],
  RESOLVED: ["CLOSED", "IN_PROGRESS"],
  CLOSED: ["OPEN"],
};

export function TicketDetailClient({ initial, canManage, users = [], userSearch = "", userPage = 1, moreUsers = false }: TicketDetailClientProps) {
  const { t, locale } = useI18n();
  const [ticket, setTicket] = useState(initial);
  const [assigneeFilter, setAssigneeFilter] = useState(userSearch);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const { run, busyKey } = useAsyncAction();
  const saving = busyKey !== null;
  const { addToast } = useToast();

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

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
  const [timeline, setTimeline] = useState<TimelineResponse | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(true);
  const [commandIdInput, setCommandIdInput] = useState(initial.relatedCommandId ?? "");
  const [serverIdInput, setServerIdInput] = useState(initial.relatedServerId ?? "");
  // What was picked in the search below each box; the typed text is sent as an id when nothing is.
  const [commandPick, setCommandPick] = useState<TicketLinkCandidate | null>(null);
  const [serverPick, setServerPick] = useState<TicketLinkCandidate | null>(null);

  // Bumped by every timeline the page shows: a read that started before a
  // newer one (or before a saved link) must not put the older state back.
  const timelineVersion = useRef(0);

  const loadTimeline = useCallback(async (opts?: { isStale?: () => boolean; cursor?: string }) => {
    const version = ++timelineVersion.current;
    const stale = () => Boolean(opts?.isStale?.()) || version !== timelineVersion.current;
    setTimelineLoading(true);
    setTimelineError(null);
    try {
      const data = await api.get<TimelineResponse>(`/api/tickets/${ticket.id}/timeline${opts?.cursor ? `?cursor=${encodeURIComponent(opts.cursor)}` : ""}`);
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

  useEffect(() => {
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads the timeline from the server
    void loadTimeline({ isStale: () => cancelled });
    return () => {
      cancelled = true;
    };
  }, [loadTimeline]);

  const updateAssignee = async (newAssigneeId: string) => {
    await run("assignee", async () => {
      const data = await api.patch<{ ticket: Ticket }>(`/api/tickets/${ticket.id}`, { assigneeId: newAssigneeId || null });
      const assignee = users.find(user => user.id === data.ticket.assigneeId) ?? null;
      setTicket((prev) => ({ ...prev, ...data.ticket, assignee }));
      await loadTimeline();
    }, { fallback: t("ticketsDetail.error.assignFailed"), onError: reportFailure });
  };

  const updatePriority = async (newPriority: string) => {
    await run("priority", async () => {
      const data = await api.patch<{ ticket: Ticket }>(`/api/tickets/${ticket.id}`, { priority: newPriority });
      // The answer carries the new SLA deadline: it restarts with the priority.
      setTicket((prev) => ({ ...prev, ...data.ticket }));
      addToast("success", t("ticketsDetail.priorityUpdated", { priority: priorityLabel(t, data.ticket.priority) }));
      await loadTimeline();
    }, { fallback: t("ticketsDetail.error.priorityFailed"), onError: reportFailure });
  };

  const updateStatus = async (newStatus: string) => {
    await run("status", async () => {
      const data = await api.patch<{ ticket: Ticket }>(`/api/tickets/${ticket.id}`, { status: newStatus });
      setTicket((prev) => ({ ...prev, ...data.ticket }));
      await loadTimeline();
    }, { fallback: t("ticketsDetail.error.updateFailed"), onError: reportFailure });
  };

  const runLink = async (body: Record<string, unknown>) => {
    await run("link", async () => {
      const data = await api.post<TimelineResponse>(`/api/tickets/${ticket.id}/timeline`, body);
      timelineVersion.current += 1;
      setTimeline(data);
      setTimelineLoading(false);
      setTimelineError(null);
      setTicket((prev) => ({
        ...prev,
        relatedCommandId: data.related.command?.id ?? null,
        relatedServerId: data.related.server?.id ?? null,
      }));
    }, { fallback: t("ticketsDetail.error.linkFailed"), onError: reportFailure });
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
            <TicketCustomer name={ticket.customerName} />
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone={STATUS_TONE[ticket.status] ?? "neutral"} size="md">
                {statusLabel(t, ticket.status)}
              </StatusBadge>
              <PriorityBadge priority={ticket.priority} label={priorityLabel(t, ticket.priority)} />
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
            {/* A handful of people need no search above the list they are picked from. */}
            {(users.length > 8 || moreUsers || userPage > 1 || Boolean(userSearch)) && (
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
            <SelectToApply
              id="ticket-assignee"
              value={ticket.assigneeId ?? ""}
              onApply={(id) => void updateAssignee(id)}
              disabled={saving}
              label={t("ticketsDetail.assignAria")}
            >
              <option value="">{t("ticketsDetail.unassigned")}</option>
              {ticket.assignee && !filteredUsers.some(user => user.id === ticket.assignee?.id) && <option value={ticket.assignee.id}>{ticket.assignee.displayName || ticket.assignee.username}</option>}
              {filteredUsers.map((u) => (
                <option key={u.id} value={u.id}>{u.displayName || u.username}</option>
              ))}
            </SelectToApply>
            </FormField>
            {(userPage > 1 || moreUsers) && (
              <div className="flex gap-3 text-xs">
                {userPage > 1 && <Link href={`?q=${encodeURIComponent(userSearch)}&usersPage=${userPage - 1}`} className="text-[var(--accent)] hover:underline">{t("common.pagination.previous")}</Link>}
                {moreUsers && <Link href={`?q=${encodeURIComponent(userSearch)}&usersPage=${userPage + 1}`} className="text-[var(--accent)] hover:underline">{t("common.pagination.next")}</Link>}
              </div>
            )}
            <FormField label={t("ticketsDetail.priorityLabel")} htmlFor="ticket-priority" hint={t("ticketsDetail.priorityHint")}>
              <SelectToApply
                id="ticket-priority"
                value={ticket.priority}
                onApply={(priority) => void updatePriority(priority)}
                disabled={saving}
              >
                {/* A priority this page has no name for (an older import) stays selectable as itself. */}
                {!PRIORITIES.some((p) => p === ticket.priority) && <option value={ticket.priority}>{ticket.priority}</option>}
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>{priorityLabel(t, p)}</option>
                ))}
              </SelectToApply>
            </FormField>
          </div>
        )}
      </div>

      {/* Nothing is known about the related objects or the events: say why, where both would be, instead of
          "not linked" twice and "no events" over a reason three cards further down. */}
      {timelineError ? (
        <Notice tone="danger" action={{ label: t("common.retry"), onClick: () => void loadTimeline() }}>{timelineError}</Notice>
      ) : null}

      <TicketRelatedObjects
        ticketId={ticket.id}
        timeline={timeline}
        canManage={canManage}
        saving={saving}
        command={{ input: commandIdInput, setInput: setCommandIdInput, pick: commandPick, setPick: setCommandPick }}
        server={{ input: serverIdInput, setInput: setServerIdInput, pick: serverPick, setPick: setServerPick }}
        runLink={runLink}
        statusLabel={(status) => statusLabel(t, status)}
      />

      <TicketTimeline timeline={timeline} timelineLoading={timelineLoading} loadTimeline={loadTimeline} />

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

      <TicketComments
        ticket={ticket}
        setTicket={setTicket}
        saving={saving}
        runSave={run}
        loadTimeline={loadTimeline}
        reportFailure={reportFailure}
      />
    </div>
  );
}
