import { useState } from "react";
import Link from "next/link";
import { operationTaskHref } from "@/lib/ui/deep-links";
import { EmptyState, ListPanel } from "@/components/page-shell";
import { Badge, Notice } from "@/components/ui-primitives";
import { SkeletonList } from "@/components/skeleton";
import { formatDateTime, formatShortDate, formatShortTime } from "@/lib/datetime/format";
import { auditFieldLabel, describeAuditChanges, describeAuditDetailValue, summarizeAuditDetail } from "@/lib/audit/detail-format";
import { Dialog } from "@/components/ui/dialog";
import { KeyValueList } from "@/components/ui/key-value";
import { labelOr, type TFn } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
import { AuditChainDrawer } from "@/components/audit-chain-drawer";
import { StatusBadge } from "@/components/status-badge";
import { ArrowDown, ArrowUp } from "@/components/icons";

type AuditLog = {
  id: string;
  actorType: string;
  actorId: string | null;
  action: string;
  severity: string;
  detail: Record<string, unknown>;
  createdAt: string;
  /** Null for a record of no customer. */
  teamId?: string | null;
  actor: { username: string; displayName: string | null } | null;
};

export type AuditListResponse = {
  logs: AuditLog[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

export type SortColumn = "time" | "actor" | "action";

type AuditResultsProps = {
  data: AuditListResponse | null;
  loading: boolean;
  error: string | null;
  fetchLogs: () => Promise<void>;
  invalidWindow: boolean;
  hasFilters: boolean;
  clearFilters: () => void;
  sortColumn: SortColumn;
  sortDir: "asc" | "desc";
  toggleSort: (column: SortColumn) => void;
  onFilterByActor: (actorId: string, actorName: string) => void;
  /** A platform administrator looking at one customer: the records of no customer among them are marked. */
  markPlatformRecords?: boolean;
};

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
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={() => onOpen(log)}
      aria-label={label}
      title={label}
      className="block min-w-0 max-w-full truncate rounded-sm text-left text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
    >
      {summarizeAuditDetail(log.detail, { action: log.action, t }) || label}
    </button>
  );
}

/** A record that belongs to no customer, shown to a platform administrator in a customer's view. */
function PlatformRecordBadge() {
  const { t } = useI18n();
  return <Badge className="ml-1.5" title={t("audit.platformRecordHint")} data-platform-record>{t("audit.platformRecord")}</Badge>;
}

function severityTone(severity: string):"accent" |"warning" |"danger" {
  const tones: Record<string,"accent" |"warning" |"danger"> = {
    INFO:"accent",
    WARNING:"warning",
    CRITICAL:"danger",
  };
  return tones[severity] ?? tones.INFO!;
}

export const enumLabel = (t: TFn, prefix: string, value: string) => labelOr(t, `${prefix}.${value}`, value);

export function formatAction(action: string, t: TFn): string {
  // Historical action aliases that do not match audit.action.<action> keys 1:1.
  const aliases: Record<string, string> = {
    "user.login": "auth.login",
    "alert.evaluate": "alert_rule.evaluate",
  };
  return labelOr(t, `audit.action.${aliases[action] ?? action}`, action);
}

/**
 * The name of a detail field as people read it ("IP address", not "ip"); a field without one keeps its key,
 * which stays in the tooltip either way so the raw record can still be matched.
 */
function detailLabel(key: string, t: (k: string) => string) {
  const label = auditFieldLabel(key, t);
  return label === key ? key : <span title={key}>{label}</span>;
}

/** A detail value in words; a change list one change a line. */
function DetailValue({ action, name, value }: { action: string; name: string; value: unknown }) {
  const { t } = useI18n();
  const changes = name === "changes" ? describeAuditChanges(value, t) : null;
  if (changes?.length) return <ul className="flex flex-col gap-1">{changes.map((line) => <li key={line}>{line}</li>)}</ul>;
  return <>{describeAuditDetailValue({ action, t }, name, value)}</>;
}

function AuditDetailsDialog({ openLog, onClose, filterByActor, setChainCommandId }: {
  openLog: AuditLog | null;
  onClose: () => void;
  filterByActor: (log: AuditLog) => void;
  setChainCommandId: (id: string) => void;
}) {
  const { t, locale } = useI18n();
  return (
    <Dialog
      size="lg"
      open={openLog !== null}
      onClose={onClose}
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
                  onClose();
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
                  items={Object.entries(openLog.detail).map(([key, value]) => ({ key, label: detailLabel(key, t),
                    value: key === "jobId" && typeof value === "string" && openLog.action === "ai.ops.recommendation.execute.autonomous"
                      ? <Link className="underline" href={operationTaskHref(`job:${value}`)}>{value}</Link>
                      : <DetailValue action={openLog.action} name={key} value={value} />, mono: key !== "changes", wide: true }))}
                />
              </div>
            )}
          </section>
        </div>
      ) : null}
    </Dialog>
  );
}

export function AuditResults({
  data, loading, error, fetchLogs, invalidWindow, hasFilters, clearFilters,
  sortColumn, sortDir, toggleSort, onFilterByActor, markPlatformRecords = false,
}: AuditResultsProps) {
  const { t, locale } = useI18n();
  // The record whose whole content is open in the dialog.
  const [openLog, setOpenLog] = useState<AuditLog | null>(null);
  const [chainCommandId, setChainCommandId] = useState<string | null>(null);
  const ariaSort = (column: SortColumn) => (column === sortColumn ? (sortDir === "asc" ? "ascending" : "descending") : "none");
  const filterByActor = (log: AuditLog) => {
    if (!log.actorId) return;
    onFilterByActor(log.actorId, log.actor ? (log.actor.displayName ?? log.actor.username) : log.actorId);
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
    <>
      <div id="audit-results" tabIndex={-1} aria-label={t("audit.details")} className="scroll-mt-24">
        {!invalidWindow && (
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
              {/* A table owns only rows: the loading and empty states sit in a row of their own. */}
              <div className="divide-y divide-[var(--border-subtle)]" role={error && !data && !loading ? undefined : "rowgroup"}>
                {loading ? (
                  <div role="row">
                    <div role="cell" className="p-4" aria-busy="true" aria-live="polite">
                      <span className="sr-only">{t("audit.loading")}</span>
                      <SkeletonList count={6} />
                    </div>
                  </div>
                ) : error && !data ? null : !data || data.logs.length === 0 ? (
                  <div role="row"><div role="cell">{emptyState}</div></div>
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
                      <div role="cell" className="text-[var(--text-primary)]">{formatAction(log.action, t)}{markPlatformRecords && log.teamId === null ? <PlatformRecordBadge /> : null}</div>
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
                      <span className="text-[var(--text-primary)] text-sm">{formatAction(log.action, t)}{markPlatformRecords && log.teamId === null ? <PlatformRecordBadge /> : null}</span>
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
        )}
      </div>

      <AuditDetailsDialog
        openLog={openLog}
        onClose={() => setOpenLog(null)}
        filterByActor={filterByActor}
        setChainCommandId={setChainCommandId}
      />

      <AuditChainDrawer
        commandRequestId={chainCommandId}
        open={chainCommandId !== null}
        onClose={() => setChainCommandId(null)}
      />
    </>
  );
}
