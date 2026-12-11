"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { EmptyState, ListPanel, Toolbar } from "@/components/page-shell";
import { Chip, CONTROL_CLASS, Notice } from "@/components/ui-primitives";
import { SkeletonList } from "@/components/skeleton";
import { Pagination } from "@/components/pagination";
import { formatDateTime, formatShortDate, formatShortTime } from "@/lib/datetime/format";
import { APP_TIME_ZONE, wallClockInAppTimeZone, zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { getErrorMessage, readRefusal } from "@/lib/http/error-message";
import { formatAuditDetail, formatAuditDetailValue } from "@/lib/audit/detail-format";
import { AUDIT_EXPORT_MAX_ROWS } from "@/lib/audit/filters";
import { Dialog } from "@/components/ui/dialog";
import { KeyValueList } from "@/components/ui/key-value";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
import { AuditChainDrawer } from "@/components/audit-chain-drawer";
import { StatusBadge } from "@/components/status-badge";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { isImeComposition } from "@/lib/ui/keyboard";

import { ArrowDown, ArrowUp, Download, X } from "@/components/icons";
type AuditLog = {
  id: string;
  actorType: string;
  actorId: string | null;
  action: string;
  severity: string;
  detail: Record<string, unknown>;
  createdAt: string;
  actor: { username: string; displayName: string | null } | null;
};

type AuditListResponse = {
  logs: AuditLog[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

type AuditLogClientProps = {
  initialActionFilter?: string;
};

/**
 * `useResourcePolling` refetches whenever the fetcher identity changes, so an
 * un-debounced search box fired one list+count query — including an ILIKE join
 * against users — per keystroke. Same window the image-bed list uses.
 */
const SEARCH_DEBOUNCE_MS = 350;
/** The actions the type filter lists; any other value in the URL gets an option of its own. */
// Values are the action names the system writes (A8-01): "auth.login" was never written, so that filter was always empty.
const KNOWN_ACTION_OPTIONS = ["auth.login_password_ok", "auth.login_failed", "auth.password_change", "storage.file_delete", "server.create", "command.execute", "download.create"];

function SortArrow({ dir }: { dir: string }) {
  return dir === "asc" ? <ArrowUp size={12} aria-hidden /> : <ArrowDown size={12} aria-hidden />;
}

function wallTime(date: Date): number {
  const { year, month, day, hour, minute, second } = wallClockInAppTimeZone(date, APP_TIME_ZONE);
  return Date.UTC(year, month - 1, day, hour, minute, second, date.getUTCMilliseconds());
}

/** Start at the earliest matching instant, end at the latest, including the whole final minute. */
export function localInputToIso(value: string, endOfMinute = false): string | null {
  if (!value) return null;
  try {
    let date = zonedDateTimeToDate(value, APP_TIME_ZONE);
    // Compare the offset on the other side of a possible fold. Its size need not be one hour.
    const day = (endOfMinute ? 1 : -1) * 86_400_000;
    const wall = wallTime(date);
    const shift = day - (wallTime(new Date(date.getTime() + day)) - wall);
    if (endOfMinute ? shift > 0 : shift < 0) {
      const other = new Date(date.getTime() + shift);
      if (wallTime(other) === wall) date = other;
    }
    if (endOfMinute && !date.getUTCSeconds() && !date.getUTCMilliseconds()) date.setUTCSeconds(59, 999);
    return date.toISOString();
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function resolveAuditWindow(from: string, to: string) {
  const start = localInputToIso(from), end = localInputToIso(to, true);
  return { start, end, invalidFrom: Boolean(from && !start), invalidTo: Boolean(to && !end) };
}

type AuditFilters = { severity: string; action: string; search: string; actorId: string; from: string; to: string };

/** The list and CSV share resolved bounds; an invalid bound must never become an unbounded query. */
export function auditFilterParams(filters: AuditFilters, bounds = resolveAuditWindow(filters.from, filters.to)): URLSearchParams {
  if (bounds.invalidFrom || bounds.invalidTo) throw new RangeError("Invalid audit time range");
  const params = new URLSearchParams();
  if (filters.severity) params.set("severity", filters.severity);
  if (filters.action) params.set("action", filters.action);
  if (filters.search.trim()) params.set("search", filters.search.trim());
  if (filters.actorId) params.set("actorId", filters.actorId);
  if (bounds.start) params.set("from", bounds.start);
  if (bounds.end) params.set("to", bounds.end);
  return params;
}

function attachmentName(disposition: string | null, fallback: string): string {
  return /filename="?([^";]+)"?/.exec(disposition ?? "")?.[1] ?? fallback;
}

function extractCommandRequestId(detail: Record<string, unknown> | null | undefined): string | null {
  if (!detail || typeof detail !== "object") return null;
  const raw = detail.commandRequestId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

/** The detail on one line, which opens the whole record: the line is cut off at the column's width. */
function DetailCell({ log, label, onOpen }: { log: AuditLog; label: string; onOpen: (log: AuditLog) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(log)}
      aria-label={label}
      title={label}
      className="block min-w-0 max-w-full truncate rounded-sm text-left font-mono text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
    >
      {formatAuditDetail(log.detail) || label}
    </button>
  );
}

function severityTone(severity: string):"accent" |"warning" |"danger" {
  const tones: Record<string,"accent" |"warning" |"danger"> = {
    INFO:"accent",
    WARNING:"warning",
    CRITICAL:"danger",
  };
  return tones[severity] ?? tones.INFO!;
}

function enumLabel(t: (k: string) => string, prefix: string, value: string): string {
  const key = `${prefix}.${value}`;
  const translated = t(key);
  return translated === key ? value : translated;
}

function formatAction(action: string, t: (k: string, vars?: Record<string, string | number>) => string): string {
  // Historical action aliases that do not match audit.action.<action> keys 1:1.
  const aliases: Record<string, string> = {
    "user.login": "auth.login",
    "alert.evaluate": "alert_rule.evaluate",
  };
  const key = `audit.action.${aliases[action] ?? action}`;
  const translated = t(key);
  return translated !== key ? translated : action;
}


/**
 * The name of a detail field as people read it ("IP address", not "ip"); a field without one keeps its key,
 * which stays in the tooltip either way so the raw record can still be matched.
 */
function detailLabel(key: string, t: (k: string) => string) {
  const labelKey = `audit.detailKey.${key}`;
  const label = t(labelKey);
  return label === labelKey ? key : <span title={key}>{label}</span>;
}

export function AuditLogClient({ initialActionFilter = "" }: AuditLogClientProps) {
  const { t, locale } = useI18n();
  const { state: urlState, setField: setUrlField, patch: patchUrl } = useUrlQueryState({
    page: "1",
    severity: "",
    action: initialActionFilter || "",
    q: "",
    sort: "time",
    dir: "desc",
    // An incident's window on the same clock as the rows, and one account's actions.
    from: "",
    to: "",
    actorId: "",
    actorName: "",
  });
  const fromFilter = urlState.from || "";
  const toFilter = urlState.to || "";
  const bounds = useMemo(() => resolveAuditWindow(fromFilter, toFilter), [fromFilter, toFilter]);
  const invalidWindow = bounds.invalidFrom || bounds.invalidTo;
  const actorIdFilter = urlState.actorId || "";
  const actorNameFilter = urlState.actorName || "";
  const page = Math.max(1, Number.parseInt(urlState.page || "1", 10) || 1);
  const setPage = (value: number) => setUrlField("page", String(Math.max(1, value)));
  const severityFilter = urlState.severity || "";
  const setSeverityFilter = (value: string) => {
    patchUrl({ severity: value, page: "1" });
  };
  const actionFilter = urlState.action || "";
  const setActionFilter = (value: string) => {
    patchUrl({ action: value, page: "1" });
  };
  const searchQuery = urlState.q || "";
  const setSearchQuery = (value: string) => {
    patchUrl({ q: value, page: "1" });
  };
  type SortColumn = "time" | "actor" | "action";
  const sortColumn: SortColumn =
    urlState.sort === "actor" || urlState.sort === "action" ? urlState.sort : "time";
  const sortDir = urlState.dir === "asc" ? "asc" : "desc";
  const ariaSort = (column: SortColumn) => (column === sortColumn ? (sortDir === "asc" ? "ascending" : "descending") : "none");
  const toggleSort = (column: SortColumn) => {
    patchUrl({
      sort: column,
      // Same column flips direction; a new column starts descending (newest /
      // Z-first is the natural default for audit review).
      dir: column === sortColumn && sortDir === "desc" ? "asc" : "desc",
      page: "1",
    });
  };
  // The input stays fully controlled; only the query the fetcher reads lags.
  const [debouncedSearch, setDebouncedSearch] = useState(searchQuery);
  // The record whose whole content is open in the dialog.
  const [openLog, setOpenLog] = useState<AuditLog | null>(null);
  const [chainCommandId, setChainCommandId] = useState<string | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchQuery), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const fetchAudit = useCallback(async (): Promise<AuditListResponse | null> => {
    if (invalidWindow) return null;
    const params = auditFilterParams({ severity: severityFilter, action: actionFilter, search: debouncedSearch, actorId: actorIdFilter, from: fromFilter, to: toFilter }, bounds);
    params.set("page", String(page));
    params.set("pageSize", "50");
    params.set("sort", sortColumn);
    params.set("direction", sortDir);
    return (await csrfFetch(`/api/audit?${params}`)) as AuditListResponse;
  }, [page, severityFilter, actionFilter, debouncedSearch, actorIdFilter, fromFilter, toFilter, bounds, invalidWindow, sortColumn, sortDir]);

  const getAuditErrorMessage = useCallback(
    (error: unknown) => getErrorMessage(error, t("audit.loadFailed")),
    [t],
  );

  const { data, loading, error, refresh: fetchLogs } = useResourcePolling<AuditListResponse | null>({
    fetcher: fetchAudit,
    intervalSeconds: 0,
    getErrorMessage: getAuditErrorMessage,
  });

  const hasFilters = Boolean(severityFilter || actionFilter || searchQuery.trim() || fromFilter || toFilter || actorIdFilter);
  const clearFilters = () => {
    patchUrl({ severity: "", action: "", q: "", from: "", to: "", actorId: "", actorName: "", page: "1" });
    setDebouncedSearch("");
  };

  // The export is fetched rather than opened in this tab: a refusal (a rate limit, a lost session) replaced the
  // whole page with its JSON. The button is busy meanwhile, a failure is said here, and so is a cut at the cap.
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<{ tone: "danger" | "warning"; text: string } | null>(null);
  const exportCap = AUDIT_EXPORT_MAX_ROWS.toLocaleString(locale === "zh" ? "zh-CN" : "en-US");
  const handleExport = async () => {
    if (exporting || invalidWindow) return;
    setExporting(true);
    setExportNotice(null);
    try {
      // What the search box shows now: the debounced copy lags 350 ms, so clearing then exporting still sent the old keyword.
      const params = auditFilterParams({ severity: severityFilter, action: actionFilter, search: searchQuery, actorId: actorIdFilter, from: fromFilter, to: toFilter }, bounds);
      const response = await csrfFetch<Response>(`/api/audit/export?${params}`, { method: "GET", raw: true });
      if (!response.ok) throw new Error((await readRefusal(response)) || t("audit.export.failed"));
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = attachmentName(response.headers.get("content-disposition"), `audit-export-${new Date().toISOString().slice(0, 10)}.csv`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      if (response.headers.get("x-audit-export-truncated") === "true") {
        setExportNotice({ tone: "warning", text: t("audit.export.truncated", { max: exportCap }) });
      }
    } catch (exportError) {
      setExportNotice({ tone: "danger", text: getErrorMessage(exportError, t("audit.export.failed")) });
    } finally {
      setExporting(false);
    }
  };
  const filterByActor = (log: AuditLog) => {
    if (!log.actorId) return;
    patchUrl({ actorId: log.actorId, actorName: log.actor ? (log.actor.displayName ?? log.actor.username) : log.actorId, page: "1" });
    setOpenLog(null);
  };
  // A filter that matched nothing is not an empty log: say which, and offer the way back.
  const emptyState = hasFilters ? (
    <EmptyState
      title={t("audit.emptyFiltered")}
      text={t("audit.emptyFilteredHint")}
      action={<ActionButton size="sm" variant="secondary" onClick={clearFilters}>{t("audit.clearFilters")}</ActionButton>}
    />
  ) : (
    <EmptyState title={t("audit.emptyTitle")} text={t("audit.empty")} />
  );
  // A failed first load is a notice with a retry, with no "nothing here" under it.
  const loadFailure = (
    <div className="p-4">
      <Notice tone="danger" action={{ label: t("common.retry"), onClick: fetchLogs }}>{error ?? t("audit.load-error")}</Notice>
    </div>
  );

  return (
    <div>
      <Toolbar className="mb-4 flex-col items-stretch gap-3 sm:items-stretch">
        <div className="flex flex-wrap gap-2">
          <input
            type="search"
            data-input
            value={searchQuery}
            aria-label={t("audit.search-placeholder")}
            onChange={(e) => {
              setSearchQuery(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !invalidWindow && !isImeComposition(e)) {
                setDebouncedSearch(searchQuery);
                fetchLogs();
              }
            }}
            placeholder={t("audit.search-placeholder")}
            className={`${CONTROL_CLASS} min-w-[240px] flex-1`}
          />
          <ActionButton variant="secondary"
            disabled={invalidWindow}
            onClick={() => {
              // Explicit search skips the debounce window.
              setDebouncedSearch(searchQuery);
              fetchLogs();
            }}>
            {t("audit.search")}
          </ActionButton>
          {hasFilters ? (
            <ActionButton
              variant="secondary"
              onClick={clearFilters}
            >
              {t("common.clear")}
            </ActionButton>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-3">
          <select
            value={severityFilter}
            onChange={(e) => {
              setSeverityFilter(e.target.value);
            }}
            aria-label={t("audit.filterBySeverity")}
            className={cn(UI_INPUT, "w-auto min-w-[10rem]")}
          >
            <option value="">{t("audit.all-severities")}</option>
            <option value="INFO">{enumLabel(t, "audit.severity", "INFO")}</option>
            <option value="WARNING">{enumLabel(t, "audit.severity", "WARNING")}</option>
            <option value="CRITICAL">{enumLabel(t, "audit.severity", "CRITICAL")}</option>
          </select>
          <select
            value={actionFilter}
            onChange={(e) => {
              setActionFilter(e.target.value);
            }}
            aria-label={t("audit.filterByAction")}
            className={cn(UI_INPUT, "w-auto min-w-[10rem]")}
          >
            <option value="">{t("audit.all-types")}</option>
            {KNOWN_ACTION_OPTIONS.map((action) => (
              <option key={action} value={action}>{formatAction(action, t)}</option>
            ))}
            {/* An action from a link or the chips below that the list above lacks: show it, not "all types". */}
            {actionFilter && !KNOWN_ACTION_OPTIONS.includes(actionFilter) ? <option value={actionFilter}>{formatAction(actionFilter, t)}</option> : null}
          </select>
          <ActionButton variant="secondary"
            disabled={invalidWindow}
            onClick={fetchLogs}>
            {t("audit.refresh")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            icon={<Download aria-hidden />}
            loading={exporting}
            disabled={exporting || invalidWindow}
            aria-describedby="audit-export-cap"
            onClick={() => void handleExport()}
          >
            {exporting ? t("audit.export.busy") : t("audit.exportCsv")}
          </ActionButton>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="ui-label grid gap-1 xl:hidden">{t("ux.sortField")}
            <select className={UI_INPUT} value={sortColumn} onChange={e => patchUrl({ sort: e.target.value, dir: sortDir, page: "1" })}>
              <option value="time">{t("audit.header.time")}</option><option value="action">{t("audit.header.type")}</option><option value="actor">{t("audit.header.actor")}</option>
            </select></label>
          <label className="ui-label grid gap-1 xl:hidden">{t("ux.sortDirection")}
            <select className={UI_INPUT} value={sortDir} onChange={e => patchUrl({ dir: e.target.value, page: "1" })}>
              <option value="asc">{t("ux.ascending")}</option><option value="desc">{t("ux.descending")}</option>
            </select></label>
          <label className="ui-label grid gap-1">
            {t("audit.filter.from")}
            <input
              type="datetime-local"
              value={fromFilter}
              aria-invalid={bounds.invalidFrom || undefined}
              aria-describedby={bounds.invalidFrom ? "audit-filter-zone audit-filter-from-error" : "audit-filter-zone"}
              max={toFilter || undefined}
              onChange={(e) => patchUrl({ from: e.target.value, page: "1" })}
              className={cn(UI_INPUT, "w-auto")}
            />
          </label>
          <label className="ui-label grid gap-1">
            {t("audit.filter.to")}
            <input
              type="datetime-local"
              value={toFilter}
              aria-invalid={bounds.invalidTo || undefined}
              aria-describedby={bounds.invalidTo ? "audit-filter-zone audit-filter-to-error" : "audit-filter-zone"}
              min={fromFilter || undefined}
              onChange={(e) => patchUrl({ to: e.target.value, page: "1" })}
              className={cn(UI_INPUT, "w-auto")}
            />
          </label>
          <span id="audit-filter-zone" className="text-xs text-[var(--text-muted)]">{t("audit.filter.timeZone", { zone: APP_TIME_ZONE })}</span>
          {actorIdFilter ? (
            <Chip
              selected
              icon={<X size={12} aria-hidden />}
              aria-label={t("audit.filter.clearActor", { name: actorNameFilter || actorIdFilter })}
              title={t("audit.filter.clearActor", { name: actorNameFilter || actorIdFilter })}
              onClick={() => patchUrl({ actorId: "", actorName: "", page: "1" })}
            >
              {t("audit.filter.actor", { name: actorNameFilter || actorIdFilter })}
            </Chip>
          ) : null}
        </div>
        {bounds.invalidFrom && <Notice id="audit-filter-from-error" tone="danger" compact>{t("audit.filter.invalidTime", { field: t("audit.filter.from"), zone: APP_TIME_ZONE })}</Notice>}
        {bounds.invalidTo && <Notice id="audit-filter-to-error" tone="danger" compact>{t("audit.filter.invalidTime", { field: t("audit.filter.to"), zone: APP_TIME_ZONE })}</Notice>}
        <p id="audit-export-cap" className="text-xs text-[var(--text-muted)]">{t("audit.export.capHint", { max: exportCap })}</p>
        {exportNotice ? (
          <Notice tone={exportNotice.tone} compact data-testid="audit-export-notice">{exportNotice.text}</Notice>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {["auth.login_password_ok","command.execute","storage.file_delete","server.delete","api_token.create"].map((action) => (
            <Chip
              key={action}
              selected={actionFilter === action}
              onClick={() => {
                setActionFilter(action);
              }}
            >
              {formatAction(action, t)}
            </Chip>
          ))}
        </div>
      </Toolbar>

      {/* A refresh that failed over a list already shown; a first load that failed says so inside the list. */}
      {!invalidWindow && error && data ? (
        <Notice tone="danger" className="mb-4" action={{ label: t("common.retry"), onClick: fetchLogs }}>{error}</Notice>
      ) : null}

      <div id="audit-results" tabIndex={-1} aria-label={t("audit.details")} className="scroll-mt-24">
      {!invalidWindow && <ListPanel title={t("audit.details")} count={data?.total ?? (loading ?"…" : 0)}>
        {/* Said once for both layouts below. */}
        {!loading && error && !data ? loadFailure : null}
        {/* Desktop: a grid of divs, given table roles so a screen reader can move by row and column. */}
        <div className="hidden xl:block" role="table" aria-label={t("audit.details")}>
          <div role="row" className="grid grid-cols-[140px_100px_120px_minmax(0,1.5fr)_minmax(0,2fr)_160px] gap-4 border-b border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-4 py-3 text-xs text-[var(--text-muted)]">
            <div role="columnheader" aria-sort={ariaSort("time")}>
              <button
                type="button"
                onClick={() => toggleSort("time")}
                aria-label={t("audit.sort.time")}
                className={`flex items-center gap-1 text-left font-medium transition hover:text-[var(--text-secondary)] ${sortColumn === "time" ? "text-[var(--text-secondary)]" : ""}`}
              >
                {t("audit.header.time")}
                {sortColumn === "time" ? <SortArrow dir={sortDir} /> : null}
              </button>
            </div>
            <div role="columnheader">{t("audit.header.level")}</div>
            <div role="columnheader" aria-sort={ariaSort("action")}>
              <button
                type="button"
                onClick={() => toggleSort("action")}
                aria-label={t("audit.sort.action")}
                className={`flex items-center gap-1 text-left font-medium transition hover:text-[var(--text-secondary)] ${sortColumn === "action" ? "text-[var(--text-secondary)]" : ""}`}
              >
                {t("audit.header.type")}
                {sortColumn === "action" ? <SortArrow dir={sortDir} /> : null}
              </button>
            </div>
            <div role="columnheader" aria-sort={ariaSort("actor")}>
              <button
                type="button"
                onClick={() => toggleSort("actor")}
                aria-label={t("audit.sort.actor")}
                className={`flex items-center gap-1 text-left font-medium transition hover:text-[var(--text-secondary)] ${sortColumn === "actor" ? "text-[var(--text-secondary)]" : ""}`}
              >
                {t("audit.header.actor")}
                {sortColumn === "actor" ? <SortArrow dir={sortDir} /> : null}
              </button>
            </div>
            <div role="columnheader">{t("audit.details")}</div>
            <div role="columnheader">{t("audit.source")}</div>
          </div>
          <div className="divide-y divide-[var(--border-subtle)]" role={data && data.logs.length > 0 && !loading ? "rowgroup" : undefined}>
            {loading ? (
              <div className="p-4" aria-busy="true" aria-live="polite">
                <span className="sr-only">{t("audit.loading")}</span>
                <SkeletonList count={6} />
              </div>
            ) : error && !data ? null : !data || data.logs.length === 0 ? (
              emptyState
            ) : (
              data.logs.map((log) => (
                <div key={log.id} role="row" className="grid grid-cols-[140px_100px_120px_minmax(0,1.5fr)_minmax(0,2fr)_160px] items-center gap-4 px-4 py-3 text-sm">
                  <div role="cell" className="text-xs text-[var(--text-muted)]">
                    {`${formatShortDate(log.createdAt, locale)} ${formatShortTime(log.createdAt, locale)}`}
                  </div>
                  <div role="cell">
                    <StatusBadge tone={severityTone(log.severity)} size="sm">
                      {enumLabel(t, "audit.severity", log.severity)}
                    </StatusBadge>
                  </div>
                  <div role="cell" className="text-[var(--text-primary)]">{formatAction(log.action, t)}</div>
                  <div role="cell" className="text-[var(--text-secondary)] truncate">
                    {log.actor ? (log.actor.displayName ?? log.actor.username) : enumLabel(t, "audit.actorType", log.actorType)}
                  </div>
                  <div role="cell" className="min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="min-w-0 flex-1">
                        <DetailCell log={log} label={t("audit.viewRecord")} onOpen={setOpenLog} />
                      </div>
                      {extractCommandRequestId(log.detail) ? (
                        <button
                          type="button"
                          onClick={() => setChainCommandId(extractCommandRequestId(log.detail))}
                          className="shrink-0 text-xs font-medium text-[var(--accent)] hover:underline"
                        >
                          {t("audit.chain.openButton")}
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <div role="cell" className="text-xs text-[var(--text-muted)]">{enumLabel(t, "audit.actorType", log.actorType)}</div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Mobile */}
        <div className="divide-y divide-[var(--border-subtle)] xl:hidden">
          {loading ? (
            <div className="p-4" aria-busy="true" aria-live="polite">
              <span className="sr-only">{t("audit.loading")}</span>
              <SkeletonList count={5} />
            </div>
          ) : error && !data ? null : !data || data.logs.length === 0 ? (
            emptyState
          ) : (
            data.logs.map((log) => (
              <div key={log.id} className="px-4 py-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--text-primary)] text-sm">{formatAction(log.action, t)}</span>
                  <StatusBadge tone={severityTone(log.severity)} size="sm">
                    {enumLabel(t, "audit.severity", log.severity)}
                  </StatusBadge>
                </div>
                <div className="text-xs text-[var(--text-muted)]">
                  {log.actor ? (log.actor.displayName ?? log.actor.username) : enumLabel(t, "audit.actorType", log.actorType)} · {formatDateTime(log.createdAt, locale)}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <DetailCell log={log} label={t("audit.viewRecord")} onOpen={setOpenLog} />
                  </div>
                  {extractCommandRequestId(log.detail) ? (
                    <button
                      type="button"
                      onClick={() => setChainCommandId(extractCommandRequestId(log.detail))}
                      className="shrink-0 text-xs font-medium text-[var(--accent)] hover:underline"
                    >
                      {t("audit.chain.openButton")}
                    </button>
                  ) : null}
                </div>
              </div>
            ))
          )}
        </div>
      </ListPanel>}</div>

      <Dialog
        size="lg"
        open={openLog !== null}
        onClose={() => setOpenLog(null)}
        title={openLog ? formatAction(openLog.action, t) : ""}
        description={openLog ? formatDateTime(openLog.createdAt, locale) : undefined}
        footer={
          openLog && (openLog.actorId || extractCommandRequestId(openLog.detail)) ? (
            <>
              {openLog.actorId ? (
                // From one entry to everything the same account did: the list had no way to narrow to an actor.
                <ActionButton variant="secondary" onClick={() => filterByActor(openLog)}>
                  {t("audit.filter.onlyThisActor")}
                </ActionButton>
              ) : null}
              {extractCommandRequestId(openLog.detail) ? (
                <ActionButton
                  variant="secondary"
                  onClick={() => {
                    const targetId = extractCommandRequestId(openLog.detail);
                    setOpenLog(null);
                    if (targetId) setChainCommandId(targetId);
                  }}
                >
                  {t("audit.chain.openButton")}
                </ActionButton>
              ) : null}
            </>
          ) : undefined
        }
      >
        {openLog ? (
          <div className="flex flex-col gap-4">
            <KeyValueList
              columns={2}
              items={[
                { label: t("audit.header.level"), value: <StatusBadge tone={severityTone(openLog.severity)} size="sm">{enumLabel(t, "audit.severity", openLog.severity)}</StatusBadge> },
                { label: t("audit.source"), value: enumLabel(t, "audit.actorType", openLog.actorType) },
                { label: t("audit.header.actor"), value: openLog.actor ? (openLog.actor.displayName ?? openLog.actor.username) : null },
                { label: t("audit.record.action"), value: openLog.action, mono: true },
              ]}
            />
            <section aria-label={t("audit.details")}>
              <h3 className="ui-title-caption mb-2">{t("audit.details")}</h3>
              {Object.keys(openLog.detail ?? {}).length === 0 ? (
                <p className="text-sm text-[var(--text-muted)]">{t("audit.record.noDetail")}</p>
              ) : (
                <div data-inset className="p-3">
                  <KeyValueList
                    items={Object.entries(openLog.detail).map(([key, value]) => ({ key, label: detailLabel(key, t), value: formatAuditDetailValue(value), mono: true, wide: true }))}
                  />
                </div>
              )}
            </section>
          </div>
        ) : null}
      </Dialog>

      <AuditChainDrawer
        commandRequestId={chainCommandId}
        open={chainCommandId !== null}
        onClose={() => setChainCommandId(null)}
      />

      {/* Pagination — server-side; keep hidden on single pages as before */}
      {!invalidWindow && data && data.totalPages > 1 ? (
        <div className="mt-6">
          <Pagination
            page={page}
            pageSize={data.pageSize}
            totalItems={data.total}
            loading={loading}
            onPageChange={setPage}
          />
        </div>
      ) : null}
    </div>
  );
}
