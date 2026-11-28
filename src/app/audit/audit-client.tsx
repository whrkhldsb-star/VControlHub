"use client";

import { useCallback, useEffect, useState } from "react";
import { useUrlQueryState } from "@/lib/hooks/use-url-query-state";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { EmptyState, ListPanel, Toolbar } from "@/components/page-shell";
import { Chip, CONTROL_CLASS, Notice } from "@/components/ui-primitives";
import { SkeletonList } from "@/components/skeleton";
import { Pagination } from "@/components/pagination";
import { formatDateTime, formatShortDate, formatShortTime } from "@/lib/datetime/format";
import { getErrorMessage } from "@/lib/http/error-message";
import { formatAuditDetail, formatAuditDetailValue } from "@/lib/audit/detail-format";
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

import { ArrowDown, ArrowUp, Download } from "@/components/icons";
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
  });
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

  const fetchAudit = useCallback(async (): Promise<AuditListResponse> => {
    const params = new URLSearchParams({ page: String(page), pageSize:"50" });
    if (severityFilter) params.set("severity", severityFilter);
    if (actionFilter) params.set("action", actionFilter);
    if (debouncedSearch.trim()) params.set("search", debouncedSearch.trim());
    params.set("sort", sortColumn);
    params.set("direction", sortDir);
    return (await csrfFetch(`/api/audit?${params}`)) as AuditListResponse;
  }, [page, severityFilter, actionFilter, debouncedSearch, sortColumn, sortDir]);

  const getAuditErrorMessage = useCallback(
    (error: unknown) => getErrorMessage(error, t("audit.loadFailed")),
    [t],
  );

  const { data, loading, error, refresh: fetchLogs } = useResourcePolling<AuditListResponse>({
    fetcher: fetchAudit,
    intervalSeconds: 0,
    getErrorMessage: getAuditErrorMessage,
  });

  const hasFilters = Boolean(severityFilter || actionFilter || searchQuery.trim());
  const clearFilters = () => {
    patchUrl({ severity: "", action: "", q: "", page: "1" });
    setDebouncedSearch("");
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
              if (e.key === "Enter" && !isImeComposition(e)) {
                setDebouncedSearch(searchQuery);
                fetchLogs();
              }
            }}
            placeholder={t("audit.search-placeholder")}
            className={`${CONTROL_CLASS} min-w-[240px] flex-1`}
          />
          <ActionButton variant="secondary"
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
            onClick={fetchLogs}>
            {t("audit.refresh")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            icon={<Download aria-hidden />}
            onClick={() => {
              const params = new URLSearchParams();
              if (severityFilter) params.set("severity", severityFilter);
              if (actionFilter) params.set("action", actionFilter);
              // What the search box shows now: the debounced copy lags 350 ms,
              // so clearing then exporting still sent the old keyword.
              if (searchQuery.trim()) params.set("search", searchQuery.trim());
              window.open(`/api/audit/export?${params.toString()}`,"_self");
            }}
          >
            {t("audit.exportCsv")}
          </ActionButton>
        </div>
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
      {error && data ? (
        <Notice tone="danger" className="mb-4" action={{ label: t("common.retry"), onClick: fetchLogs }}>{error}</Notice>
      ) : null}

      <ListPanel title={t("audit.details")} count={data?.total ?? (loading ?"…" : 0)}>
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
      </ListPanel>

      <Dialog
        size="lg"
        open={openLog !== null}
        onClose={() => setOpenLog(null)}
        title={openLog ? formatAction(openLog.action, t) : ""}
        description={openLog ? formatDateTime(openLog.createdAt, locale) : undefined}
        footer={
          openLog && extractCommandRequestId(openLog.detail) ? (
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
      {data && data.totalPages > 1 ? (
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
