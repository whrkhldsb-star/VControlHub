"use client";

import { useEffect, useMemo, useState } from "react";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { api, apiRequest } from "@/lib/http/api-client";
import { Toolbar } from "@/components/page-shell";
import { Chip, Notice } from "@/components/ui-primitives";
import { Pagination } from "@/components/pagination";
import { APP_TIME_ZONE, wallClockInAppTimeZone, zonedDateTimeToDate } from "@/lib/datetime/time-zone";
import { getErrorMessage, readRefusal } from "@/lib/http/error-message";
import { AUDIT_ELEVATED_SEVERITY, AUDIT_EXPORT_MAX_ROWS, AUDIT_SEARCH_DEFAULT_DAYS } from "@/lib/audit/filters";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
import { switchCustomer } from "@/lib/hooks/customer-scope";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { isImeComposition } from "@/lib/ui/keyboard";
import { Download, X } from "@/components/icons";
import { AuditResults, enumLabel, formatAction, type AuditListResponse, type SortColumn } from "./audit-results";

/** Every new query is read: without this wait the search box asked for a list and a count — an ILIKE join against users — per keystroke. */
const SEARCH_DEBOUNCE_MS = 350;
/** The actions the type filter lists; any other value in the URL gets an option of its own. */
// Values are the action names the system writes: "auth.login" was never written, so that filter was always empty.
const KNOWN_ACTION_OPTIONS = [
  "auth.login_password_ok", "auth.login_failed", "auth.password_change", "storage.file_delete", "storage.file_copy",
  "storage.archive_extract", "storage.archive_compress", "storage.file_agent_fences_resolved", "server.agent_handover_staged",
  "server.create", "command.execute", "download.create", "ai.ops.recommendation.execute",
];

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

type AuditFilters = { severity: string; action: string; search: string; actorId: string; actorType?: string; from: string; to: string };

/** The list and CSV share resolved bounds; an invalid bound must never become an unbounded query. */
export function auditFilterParams(filters: AuditFilters, bounds = resolveAuditWindow(filters.from, filters.to)): URLSearchParams {
  if (bounds.invalidFrom || bounds.invalidTo) throw new RangeError("Invalid audit time range");
  const params = new URLSearchParams();
  if (filters.severity) params.set("severity", filters.severity);
  if (filters.action) params.set("action", filters.action);
  if (filters.search.trim()) params.set("search", filters.search.trim());
  if (filters.actorId) params.set("actorId", filters.actorId);
  if (filters.actorType) params.set("actorType", filters.actorType);
  if (bounds.start) params.set("from", bounds.start);
  if (bounds.end) params.set("to", bounds.end);
  return params;
}

function attachmentName(disposition: string | null, fallback: string): string {
  return /filename="?([^";]+)"?/.exec(disposition ?? "")?.[1] ?? fallback;
}

type CustomerScope = "own" | "selected";

function ActorScope({ scope }: { scope: CustomerScope }) {
  const { t } = useI18n();
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState("");
  async function showAll() {
    setSwitching(true);
    setError("");
    try {
      await switchCustomer(null, null);
      // Reload the same URL so the overview, list and export use the new session and the same filters.
      window.location.reload();
    } catch (cause) {
      setError(getErrorMessage(cause, t("nav.customerSwitchFailed")));
      setSwitching(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-[var(--text-secondary)]">
      {t(scope === "selected" ? "audit.filter.customerScopeWithPlatform" : "audit.filter.customerScope")}
      {scope === "selected" && (
        <ActionButton size="sm" variant="secondary" loading={switching} onClick={showAll}>
          {t("audit.filter.allCustomers")}
        </ActionButton>
      )}
      {error && <Notice tone="danger" compact>{error}</Notice>}
    </div>
  );
}

function useAuditQuery() {
  const { t, locale } = useI18n();
  const { state: urlState, setField: setUrlField, patch: patchUrl } = useUrlQueryState({
    page: "1",
    severity: "",
    action: "",
    actorType: "",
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
  const actorType = urlState.actorType;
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
  const sortColumn: SortColumn =
    urlState.sort === "actor" || urlState.sort === "action" ? urlState.sort : "time";
  const sortDir: "asc" | "desc" = urlState.dir === "asc" ? "asc" : "desc";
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
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(searchQuery), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  let listQuery: string | null = null;
  if (!invalidWindow) {
    const params = auditFilterParams({ severity: severityFilter, action: actionFilter, search: debouncedSearch, actorId: actorIdFilter, actorType, from: fromFilter, to: toFilter }, bounds);
    params.set("page", String(page));
    params.set("pageSize", "50");
    params.set("sort", sortColumn);
    params.set("direction", sortDir);
    listQuery = params.toString();
  }
  const audit = useApiResource<AuditListResponse | null>({
    key: String(listQuery),
    fetcher: (signal) => listQuery === null ? Promise.resolve(null) : api.get<AuditListResponse>(`/api/audit?${listQuery}`, { signal }),
    keepPreviousData: true,
    errorFallback: t("audit.loadFailed"),
  });
  const { data, error, reload: fetchLogs } = audit;
  // The rows of the previous query stay on screen while the next one loads.
  const loading = audit.loading && data === null;

  const hasFilters = Boolean(severityFilter || actionFilter || searchQuery.trim() || fromFilter || toFilter || actorIdFilter || actorType);
  const clearFilters = () => {
    patchUrl({ severity: "", action: "", q: "", from: "", to: "", actorId: "", actorName: "", actorType: "", page: "1" });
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
      const params = auditFilterParams({ severity: severityFilter, action: actionFilter, search: searchQuery, actorId: actorIdFilter, actorType, from: fromFilter, to: toFilter }, bounds);
      const response = await apiRequest<Response>(`/api/audit/export?${params}`, { method: "GET", raw: true });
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

  return {
    results: { data, error, fetchLogs, loading, invalidWindow, hasFilters, clearFilters, sortColumn, sortDir, toggleSort },
    page, setPage, patchUrl,
    filters: {
      searchQuery, setSearchQuery, setDebouncedSearch, fromFilter, toFilter, bounds,
      severityFilter, setSeverityFilter, actorType, actorIdFilter, actorNameFilter, actionFilter, setActionFilter,
    },
    exporting, exportNotice, handleExport, exportCap,
  };
}

function AuditToolbar({ query, customerScope }: {
  query: ReturnType<typeof useAuditQuery>;
  customerScope?: CustomerScope;
}) {
  const { t } = useI18n();
  const { patchUrl, exporting, exportNotice, handleExport, exportCap } = query;
  const { invalidWindow, hasFilters, clearFilters, sortColumn, sortDir, fetchLogs } = query.results;
  const {
    searchQuery, setSearchQuery, setDebouncedSearch, fromFilter, toFilter, bounds,
    severityFilter, setSeverityFilter, actorType, actorIdFilter, actorNameFilter, actionFilter, setActionFilter,
  } = query.filters;
  return (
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
          className={`${UI_INPUT} min-w-[240px] flex-1`}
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
      {searchQuery.trim() && !fromFilter ? (
        <p className="text-xs text-[var(--text-muted)]">{t("audit.search.window", { days: AUDIT_SEARCH_DEFAULT_DAYS })}</p>
      ) : null}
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
          <option value={AUDIT_ELEVATED_SEVERITY}>{t("audit.severity.elevated")}</option>
        </select>
        <select
          aria-label={t("audit.source")}
          className={cn(UI_INPUT, "w-auto min-w-[10rem]")}
          value={actorType}
          onChange={event => patchUrl({ actorType: event.target.value, actorId: "", actorName: "", page: "1" })}
        >
          <option value="">{t("audit.allSources")}</option>
          {["USER", "SYSTEM", "ASSISTANT"].map(value =>
            <option key={value} value={value}>{enumLabel(t, "audit.actorType", value)}</option>)}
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
      {actorIdFilter && customerScope && <ActorScope scope={customerScope} />}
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
  );
}

export function AuditLogClient({ customerScope }: { customerScope?: CustomerScope } = {}) {
  const { t } = useI18n();
  const query = useAuditQuery();
  const { page, setPage, patchUrl } = query;
  const { invalidWindow, data, error, fetchLogs, loading } = query.results;
  return (
    <div>
      <AuditToolbar query={query} customerScope={customerScope} />

      {/* A refresh that failed over a list already shown; a first load that failed says so inside the list. */}
      {!invalidWindow && error && data ? (
        <Notice tone="danger" className="mb-4" action={{ label: t("common.retry"), onClick: fetchLogs }}>{error}</Notice>
      ) : null}

      <AuditResults
        {...query.results}
        onFilterByActor={(actorId, actorName) => patchUrl({ actorId, actorName, page: "1" })}
        markPlatformRecords={customerScope === "selected"}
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
