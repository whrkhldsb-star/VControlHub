"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { BOARD_PREVIEW_SIZE } from "@/lib/ticket/workspace-dto";
import { getSlaStatus, type SlaStatus } from "@/lib/ticket/sla-policy";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { parseTicketFilters } from "@/lib/ticket/filters";
import { api } from "@/lib/http/api-client";
import type { TicketWorkspaceBoard, TicketWorkspacePage, TicketWorkspaceTicket } from "@/lib/ticket/workspace-dto";

import { labelOr } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import { UI_INPUT, type Tone } from "@/lib/ui/classes";
import { StatusBadge } from "@/components/status-badge";
import { Badge, SegmentedControl } from "@/components/ui-primitives";
import { Pagination } from "@/components/pagination";
import { CountBadge, EmptyState } from "@/components/page-shell";
import { ActionButton } from "@/components/action-button";
import { Plus } from "@/components/icons";
import { cn } from "@/lib/ui/cn";
import { PriorityBadge } from "./priority-badge";
import { TICKET_STATUS_TONE } from "./ticket-tones";
import { TicketCustomer } from "./ticket-customer";

export type { TicketWorkspaceTicket } from "@/lib/ticket/workspace-dto";

type Props = {
  /** The page the URL asked for, rendered by the server (null when it rendered the board). */
  initialPage: TicketWorkspacePage | null;
  /** The board the URL asked for (null when it rendered the list). */
  initialBoard: TicketWorkspaceBoard | null;
  canManage: boolean;
  allCustomers?: boolean;
  now: string;
  /** Opens the new-ticket form; offered by the empty list when the account may create tickets. */
  onCreate?: () => void;
};

type ViewMode = "list" | "board";
/** What one read of the workspace returned: a page of the list, or the board's columns. */
type WorkspaceRead = { view: "list"; page: TicketWorkspacePage } | { view: "board"; columns: TicketWorkspaceBoard };

const STATUSES = ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"] as const;
const PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;
const CATEGORIES = ["incident", "request", "question", "feedback"] as const;
const SLA_STATUSES: SlaStatus[] = ["ok", "warning", "breached", "none"];

const slaTone: Record<Exclude<SlaStatus, "none">, Tone> = {
  ok: "success",
  warning: "warning",
  breached: "danger",
};

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const label = (t: Translate, prefix: string, value: string) => labelOr(t, `${prefix}.${value}`, value.replaceAll("_", " "));

function TicketCard({ ticket, nowMs, compact = false }: { ticket: TicketWorkspaceTicket; nowMs: number; compact?: boolean }) {
  const { t, locale } = useI18n();
  const slaStatus = getSlaStatus(ticket, nowMs);
  return (
    <Link href={`/tickets/${ticket.id}`} data-ticket-card data-inset={compact ? "" : undefined} className={`block transition hover:bg-[var(--surface-hover)] ${compact ? "p-3" : "px-5 py-4"}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <TicketCustomer name={ticket.customerName} />
          <div className="flex flex-wrap items-center gap-2">
            <h3 className={cn("ui-title-group min-w-0", compact ? "truncate" : "line-clamp-2 [overflow-wrap:anywhere]")}>{ticket.title}</h3>
            <PriorityBadge priority={ticket.priority} label={label(t, "ticketsPage.priority", ticket.priority)} />
            {ticket.category && (
              <Badge tone="neutral">{label(t, "ticketsPage.category", ticket.category)}</Badge>
            )}
          </div>
        </div>
        {!compact && (
          <StatusBadge tone={TICKET_STATUS_TONE[ticket.status] ?? "neutral"} size="sm" className="shrink-0">
            {label(t, "ticketsPage.status", ticket.status)}
          </StatusBadge>
        )}
      </div>
      {!compact && <p className="mt-1.5 line-clamp-2 text-xs leading-5 text-[var(--text-muted)] [overflow-wrap:anywhere]">{ticket.description}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-muted)]">
        {slaStatus !== "none" && (
          <StatusBadge tone={slaTone[slaStatus]} size="sm">
            {t(`ticketsPage.sla.${slaStatus}`)}
          </StatusBadge>
        )}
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

function useTicketWorkspace({ initialPage, initialBoard, now }: Props) {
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

  // router.refresh() (after a ticket is created) renders the page again with
  // new first-page data. The lists are state, so the new ticket stayed out of
  // view until a filter changed: a new server render re-reads the current view.
  const [serverRender, setServerRender] = useState({ initialPage, initialBoard, round: 0 });
  if (serverRender.initialPage !== initialPage || serverRender.initialBoard !== initialBoard) {
    setServerRender({ initialPage, initialBoard, round: serverRender.round + 1 });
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
  // Filtered and paged by the server: the counts above cover every ticket, so the list must be able to reach
  // every one of them too. The server already rendered what the URL first asked for, and only the newest
  // request shows its answer: an older one answering late would put the previous filter's tickets back.
  const { data: read, loading, error: loadError, reload } = useApiResource<WorkspaceRead>({
    key: `${serverRender.round}:${request}`,
    fetcher: async (signal) => view === "board"
      ? { view: "board", columns: (await api.get<{ columns: TicketWorkspaceBoard }>(request, { signal })).columns }
      : { view: "list", page: await api.get<TicketWorkspacePage>(request, { signal }) },
    initialData: initialPage ? { view: "list", page: initialPage } : initialBoard ? { view: "board", columns: initialBoard } : undefined,
    keepPreviousData: true,
    // "" when there is no reason for people: the sentence then says only that it failed.
    errorFallback: "",
    onSuccess: () => setLoadedAtMs(Date.now()),
  });
  const listPage = read?.view === "list" ? read.page : null;
  const board = read?.view === "board" ? read.columns : null;
  const loadFailed = loadError !== null;

  const clearFilters = () => {
    setDebouncedSearch("");
    patchUrl({ status: "", priority: "", category: "", sla: "", q: "", slaStatus: "", search: "", assigneeId: "", page: "1" });
  };

  const filtersActive = Boolean(status || priority || category || assigneeId || slaStatus || search.trim());
  const listTickets = listPage?.tickets ?? [];
  const total = view === "board"
    ? STATUSES.reduce((sum, columnStatus) => sum + (board?.[columnStatus]?.total ?? 0), 0)
    : (listPage?.total ?? 0);

  return {
    setUrlField, patchUrl, view, setView, status, wide, column, setStatus, priority, setPriority,
    category, setCategory, slaStatus, setSlaStatus, search, setSearch, page, setPage, nowMs,
    loading, loadError, reload, listPage, board, loadFailed, clearFilters, filtersActive,
    listTickets, total,
  };
}

export function TicketWorkspace(props: Props) {
  const { canManage, allCustomers, onCreate } = props;
  const { t } = useI18n();
  const {
    setUrlField, patchUrl, view, setView, status, wide, column, setStatus, priority, setPriority,
    category, setCategory, slaStatus, setSlaStatus, search, setSearch, page, setPage, nowMs,
    loading, loadError, reload, listPage, board, loadFailed, clearFilters, filtersActive,
    listTickets, total,
  } = useTicketWorkspace(props);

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
              {allCustomers ? t("ticketsPage.workspace.allHint") : canManage ? t("ticketsPage.workspace.manageHint") : t("ticketsPage.workspace.personalHint")}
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
        <div className="mt-4 grid grid-cols-2 gap-3 xl:grid-cols-5">
          <label className="ui-label grid gap-1 max-xl:col-span-2">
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
          <ActionButton size="sm" variant="ghost" onClick={() => void reload()}>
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
