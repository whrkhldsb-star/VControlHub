"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { BOARD_PREVIEW_SIZE } from "@/lib/ticket/workspace-dto";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { parseTicketFilters } from "@/lib/ticket/filters";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { getErrorMessage } from "@/lib/http/error-message";
import type { TicketWorkspaceBoard, TicketWorkspacePage, TicketWorkspaceTicket } from "@/lib/ticket/workspace-dto";

import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import { UI_INPUT } from "@/lib/ui/classes";
import { StatusBadge, type StatusTone } from "@/components/status-badge";
import { Badge, SegmentedControl } from "@/components/ui-primitives";
import { Pagination } from "@/components/pagination";
import { CountBadge, EmptyState } from "@/components/page-shell";
import { ActionButton } from "@/components/action-button";
import { Plus } from "@/components/icons";

export type { TicketWorkspaceTicket } from "@/lib/ticket/workspace-dto";

type Props = {
  /** The page the URL asked for, rendered by the server (null when it rendered the board). */
  initialPage: TicketWorkspacePage | null;
  /** The board the URL asked for (null when it rendered the list). */
  initialBoard: TicketWorkspaceBoard | null;
  canManage: boolean;
  now: string;
  /** Opens the new-ticket form; offered by the empty list when the account may create tickets. */
  onCreate?: () => void;
};

type SlaStatus = "ok" | "warning" | "breached" | "none";
type ViewMode = "list" | "board";

const STATUSES = ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"] as const;
const PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;
const CATEGORIES = ["incident", "request", "question", "feedback"] as const;
const SLA_STATUSES: SlaStatus[] = ["ok", "warning", "breached", "none"];

const statusTone: Record<string, StatusTone> = {
  OPEN: "accent",
  IN_PROGRESS: "warning",
  RESOLVED: "success",
  CLOSED: "neutral",
};

const priorityTone: Record<string, string> = {
  LOW: "text-[var(--text-muted)]",
  NORMAL: "text-[var(--text-secondary)]",
  HIGH: "text-[var(--warning)]",
  URGENT: "text-[var(--danger)]",
};

const slaTone: Record<SlaStatus, StatusTone> = {
  ok: "success",
  warning: "warning",
  breached: "danger",
  none: "neutral",
};

function getSlaStatus(ticket: TicketWorkspaceTicket, nowMs: number): SlaStatus {
  if (!ticket.slaDueAt || ticket.status === "CLOSED" || ticket.status === "RESOLVED") return "none";
  const remaining = new Date(ticket.slaDueAt).getTime() - nowMs;
  if (remaining < 0) return "breached";
  if (remaining < 60 * 60 * 1000) return "warning";
  return "ok";
}

type Translate = (key: string, vars?: Record<string, string | number>) => string;

function label(t: Translate, prefix: string, value: string): string {
  const key = `${prefix}.${value}`;
  const translated = t(key);
  return translated === key ? value.replaceAll("_", "") : translated;
}

function TicketCard({ ticket, nowMs, compact = false }: { ticket: TicketWorkspaceTicket; nowMs: number; compact?: boolean }) {
  const { t, locale } = useI18n();
  const slaStatus = getSlaStatus(ticket, nowMs);
  return (
    <Link href={`/tickets/${ticket.id}`} data-inset={compact ? "" : undefined} className={`block transition hover:bg-[var(--surface-hover)] ${compact ? "p-3" : "px-5 py-4"}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="ui-title-group truncate">{ticket.title}</h3>
            <span className={`text-xs font-semibold ${priorityTone[ticket.priority] ?? "text-[var(--text-muted)]"}`}>
              {label(t, "ticketsPage.priority", ticket.priority)}
            </span>
            {ticket.category && (
              <Badge tone="neutral">{label(t, "ticketsPage.category", ticket.category)}</Badge>
            )}
          </div>
          {!compact && <p className="mt-1.5 line-clamp-2 text-xs leading-5 text-[var(--text-muted)]">{ticket.description}</p>}
          <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
            <StatusBadge tone={slaTone[slaStatus]} size="sm">
              {t(`ticketsPage.sla.${slaStatus}`)}
            </StatusBadge>
            {ticket.slaDueAt && (
              <span>{t("ticketsPage.sla.due", { time: formatDateTime(ticket.slaDueAt, locale) })}</span>
            )}
            {!compact && ticket.creator && (
              <span>{t("ticketsPage.creator", { name: ticket.creator.displayName || ticket.creator.username })}</span>
            )}
            {!compact && ticket.assignee && (
              <span>{t("ticketsPage.assignee", { name: ticket.assignee.displayName || ticket.assignee.username })}</span>
            )}
            {!compact && <span>{t("ticketsPage.createdAt", { time: formatDateTime(ticket.createdAt, locale) })}</span>}
          </div>
        </div>
        {!compact && (
          <StatusBadge tone={statusTone[ticket.status] ?? "neutral"} size="md" className="shrink-0">
            {label(t, "ticketsPage.status", ticket.status)}
          </StatusBadge>
        )}
      </div>
    </Link>
  );
}

const PAGE_SIZE = 30;
const boardWide = "(min-width: 64rem)";
function subscribeBoardWidth(notify: () => void) {
  const media = window.matchMedia?.(boardWide);
  media?.addEventListener?.("change", notify);
  return () => media?.removeEventListener?.("change", notify);
}
/** Typing in the search box waits this long before asking the server. */
const FETCH_DELAY_MS = 250;

export function TicketWorkspace({ initialPage, initialBoard, canManage, now, onCreate }: Props) {
  const { t } = useI18n();
  const { state: urlState, setField: setUrlField, patch: patchUrl } = useUrlQueryState({
    view: "list",
    column: "",
    status: "",
    priority: "",
    category: "",
    sla: "",
    q: "",
    search: "",
    slaStatus: "",
    assigneeId: "",
    page: "1",
  });
  const view = (urlState.view === "board" ? "board" : "list") as ViewMode;
  const setView = (value: ViewMode) => setUrlField("view", value);
  const filters = parseTicketFilters((key) => urlState[key as keyof typeof urlState]);
  const status = filters.status ?? "";
  const wide = useSyncExternalStore(subscribeBoardWidth, () => window.matchMedia?.(boardWide)?.matches ?? true, () => false);
  const column = STATUSES.find(s => s === urlState.column) ?? STATUSES.find(s => s === status) ?? "OPEN";
  const setStatus = (value: string) => patchUrl({ status: value, page: "1" });
  const priority = filters.priority ?? "";
  const setPriority = (value: string) => patchUrl({ priority: value, page: "1" });
  const category = urlState.category || "";
  const setCategory = (value: string) => patchUrl({ category: value, page: "1" });
  const slaStatus = filters.slaStatus ?? "";
  const setSlaStatus = (value: string) => patchUrl({ sla: value, slaStatus: "", page: "1" });
  const search = urlState.search || urlState.q || "";
  const assigneeId = filters.assigneeId;
  const setSearch = (value: string) => patchUrl({ q: value, search: "", page: "1" });
  const page = Math.max(1, Number.parseInt(urlState.page || "1", 10) || 1);
  const setPage = (value: number) => setUrlField("page", String(Math.max(1, value)));
  // SLA labels are judged at the time the list was read: the server's render
  // time at first, then each reload's. Fixed at the first render, a ticket a
  // later "breached" filter returned still showed as "due soon".
  const [loadedAtMs, setLoadedAtMs] = useState<number | null>(null);
  const serverNowMs = useMemo(() => new Date(now).getTime(), [now]);
  const nowMs = loadedAtMs ?? serverNowMs;

  // Filtered and paged by the server: the counts above cover every ticket,
  // so the list must be able to reach every one of them too.
  const [listPage, setListPage] = useState<TicketWorkspacePage | null>(initialPage);
  const [board, setBoard] = useState<TicketWorkspaceBoard | null>(initialBoard);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadFailed = loadError !== null;
  const [reloadKey, setReloadKey] = useState(0);
  // router.refresh() (after a ticket is created) renders the page again with
  // new first-page data. The lists are state, so the new ticket stayed out of
  // view until a filter changed: a new server render re-reads the current view.
  const [serverRender, setServerRender] = useState({ initialPage, initialBoard });
  if (serverRender.initialPage !== initialPage || serverRender.initialBoard !== initialBoard) {
    setServerRender({ initialPage, initialBoard });
    setReloadKey((key) => key + 1);
  }
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), FETCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [search]);

  const request = useMemo(() => {
    const params = new URLSearchParams();
    if (view === "board") { params.set("view", "board"); params.set("perColumn", String(BOARD_PREVIEW_SIZE)); }
    else params.set("page", String(page));
    if (status) params.set("status", status);
    if (priority) params.set("priority", priority);
    if (category) params.set("category", category);
    if (assigneeId) params.set("assigneeId", assigneeId);
    if (slaStatus) params.set("slaStatus", slaStatus);
    if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());
    return `/api/tickets?${params.toString()}`;
  }, [assigneeId, category, debouncedSearch, page, priority, slaStatus, status, view]);
  // The server already rendered what the URL first asked for.
  const renderedRequest = useRef(request);
  // Only the newest request may show its answer: an older one answering
  // late would put the previous filter's tickets back.
  const latestRequest = useRef(0);
  useEffect(() => {
    if (renderedRequest.current === request && reloadKey === 0) return;
    renderedRequest.current = "";
    const id = ++latestRequest.current;
    setLoading(true);
    void (async () => {
      try {
        if (view === "board") {
          const data = await csrfFetch<{ columns: TicketWorkspaceBoard }>(request);
          if (id !== latestRequest.current) return;
          setBoard(data.columns);
          setLoadedAtMs(Date.now());
        } else {
          const data = await csrfFetch<TicketWorkspacePage>(request);
          if (id !== latestRequest.current) return;
          setListPage(data);
          setLoadedAtMs(Date.now());
        }
        setLoadError(null);
      } catch (error) {
        // "" when there is no reason for people: the sentence then says only that it failed.
        if (id === latestRequest.current) setLoadError(getErrorMessage(error, ""));
      } finally {
        if (id === latestRequest.current) setLoading(false);
      }
    })();
  }, [reloadKey, request, view]);

  const clearFilters = () => {
    setDebouncedSearch("");
    patchUrl({ status: "", priority: "", category: "", sla: "", q: "", slaStatus: "", search: "", assigneeId: "", page: "1" });
  };

  const filtersActive = Boolean(status || priority || category || assigneeId || slaStatus || search.trim());
  const listTickets = listPage?.tickets ?? [];
  const total = view === "board"
    ? STATUSES.reduce((sum, columnStatus) => sum + (board?.[columnStatus]?.total ?? 0), 0)
    : (listPage?.total ?? 0);
  // No ticket at all (rather than none that match): the empty list offers to write the first one.
  const emptyState = (busy: boolean) =>
    busy ? (
      <EmptyState text={t("common.loading")} />
    ) : filtersActive ? (
      <EmptyState
        title={t("ticketsPage.emptyFiltered")}
        action={
          <ActionButton size="sm" variant="outline" onClick={clearFilters}>
            {t("ticketsPage.filter.clear")}
          </ActionButton>
        }
      />
    ) : (
      <EmptyState
        title={t("ticketsPage.emptyNone")}
        action={onCreate ? (
          <ActionButton size="sm" variant="primary" icon={<Plus size={14} aria-hidden />} onClick={onCreate}>
            {t("ticketsPage.form.title")}
          </ActionButton>
        ) : undefined}
      />
    );

  return (
    <section data-card className="overflow-hidden !p-0">
      <div className="border-b border-[var(--border)] p-4 sm:p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="ui-title-section">{t("ticketsPage.listHeader")}</h2>
              <CountBadge>{total}</CountBadge>
            </div>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              {canManage ? t("ticketsPage.workspace.manageHint") : t("ticketsPage.workspace.personalHint")}
            </p>
          </div>
          <SegmentedControl
            ariaLabel={t("ticketsPage.kanban.viewLabel")}
            value={view}
            onChange={setView}
            options={[
              { value: "list", label: t("ticketsPage.kanban.list") },
              { value: "board", label: t("ticketsPage.kanban.toggle") },
            ]}
          />
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          <label className="ui-label grid gap-1">
            {t("ticketsPage.filter.search")}
            <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("ticketsPage.filter.search")} className={UI_INPUT} />
          </label>
          <FilterSelect labelText={t("ticketsPage.filter.status")} value={status} onChange={setStatus} allLabel={t("ticketsPage.filter.all")} options={STATUSES.map((value) => ({ value, label: label(t, "ticketsPage.status", value) }))} />
          <FilterSelect labelText={t("ticketsPage.filter.priority")} value={priority} onChange={setPriority} allLabel={t("ticketsPage.filter.all")} options={PRIORITIES.map((value) => ({ value, label: label(t, "ticketsPage.priority", value) }))} />
          <FilterSelect labelText={t("ticketsPage.filter.category")} value={category} onChange={setCategory} allLabel={t("ticketsPage.filter.all")} options={CATEGORIES.map((value) => ({ value, label: label(t, "ticketsPage.category", value) }))} />
          <FilterSelect labelText={t("ticketsPage.filter.slaStatus")} value={slaStatus} onChange={setSlaStatus} allLabel={t("ticketsPage.filter.all")} options={SLA_STATUSES.map((value) => ({ value, label: t(`ticketsPage.sla.${value}`) }))} />
        </div>
        {filtersActive ? (
          <div className="mt-3 flex justify-end">
            <ActionButton size="sm" variant="ghost" onClick={clearFilters}>
              {t("ticketsPage.filter.clear")}
            </ActionButton>
          </div>
        ) : null}
      </div>

      {loadFailed ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3 text-xs text-[var(--danger)]">
          <span>{loadError ? t("ticketsPage.loadFailed", { error: loadError }) : t("ticketsPage.loadFailedPlain")}</span>
          <ActionButton size="sm" variant="ghost" onClick={() => setReloadKey((key) => key + 1)}>
            {t("common.retry")}
          </ActionButton>
        </div>
      ) : null}
      <div aria-busy={loading || undefined}>
      {view === "list" ? (
        // Nothing under a failed load: what this view holds is not known.
        listTickets.length === 0 ? (
          loadFailed && !loading ? null : emptyState(loading)
        ) : (
          <>
            <div className="divide-y divide-[var(--border-subtle)]">{listTickets.map((ticket) => <TicketCard key={ticket.id} ticket={ticket} nowMs={nowMs} />)}</div>
            {total > PAGE_SIZE ? (
              <Pagination page={listPage?.page ?? page} pageSize={PAGE_SIZE} totalItems={total} onPageChange={setPage} />
            ) : null}
          </>
        )
      ) : !board || total === 0 ? (
        loadFailed && !loading ? null : emptyState(loading || !board)
      ) : (
        <div className="grid gap-4 overflow-x-auto p-4 lg:grid-cols-4">
          {!wide && <label className="ui-label grid gap-1">{t("ux.boardColumn")}
            <select value={column} onChange={e => setUrlField("column", e.target.value)} className={UI_INPUT}>
              {STATUSES.map(s => <option key={s} value={s}>{label(t, "ticketsPage.status", s)} ({board[s]?.total ?? 0})</option>)}
            </select></label>}
          {(wide ? STATUSES : [column]).map((columnStatus) => {
            const column = board[columnStatus] ?? { tickets: [], total: 0 };
            const shown = column.tickets.slice(0, BOARD_PREVIEW_SIZE);
            return (
              <div key={columnStatus} data-testid={`ticket-column-${columnStatus}`} data-tile className="min-w-0 p-3">
                <div className="mb-3 flex items-center justify-between text-xs font-semibold text-[var(--text-secondary)]">
                  <span>{label(t, "ticketsPage.status", columnStatus)}</span><span>{column.total}</span>
                </div>
                <div className="space-y-3">{shown.map((ticket) => <TicketCard key={ticket.id} ticket={ticket} nowMs={nowMs} compact />)}</div>
                {column.total > shown.length ? (
                  <div className="mt-3 text-center">
                    <ActionButton
                      size="xs"
                      variant="ghost"
                      onClick={() => patchUrl({ view: "list", status: columnStatus, page: "1" })}
                    >
                      {t("ticketsPage.kanban.partial", { shown: shown.length, total: column.total })}
                    </ActionButton>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      </div>
    </section>
  );
}

function FilterSelect({ labelText, value, onChange, allLabel, options }: { labelText: string; value: string; onChange: (value: string) => void; allLabel: string; options: Array<{ value: string; label: string }> }) {
  return (
    <label className="ui-label grid gap-1">
      {labelText}
      <select value={value} onChange={(event) => onChange(event.target.value)} className={UI_INPUT}>
        <option value="">{allLabel}</option>
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  );
}
