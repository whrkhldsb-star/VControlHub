"use client";

import { useEffect, type Dispatch, type ReactNode, type SetStateAction } from "react";

import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import type {
  AiOpsLogRecord,
  AiOpsMode,
  AiOpsStatus,
  AiOpsTriggerType,
} from "@/lib/ai/ops/types";
import type { AiOpsSummary } from "@/lib/ai/ops/service";
import { UI_INPUT, UI_LABEL } from "@/lib/ui/classes";
import { aiProvidersHref } from "@/lib/ui/deep-links";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { EmptyState, MetricPanel } from "@/components/page-shell";
import { ScanActionHeading, ScanFinding } from "./scan-finding";
import { RecommendationControls } from "./recommendation-controls";
import { ActionReceipt, hasReceipt } from "./action-receipt";
import { Sparkles } from "@/components/icons";

export type AiOpsSettings = {
  mode: AiOpsMode;
  providerId: string | null;
  scanScheduleHour: number;
};

/**
 * The provider the saved setting points at, as the page found it. It need not be one of the reader's own
 * providers (another administrator may have chosen it), and it may be gone: disabled or deleted providers are
 * skipped by the scan, which then runs its built-in checks only.
 */
export type AiOpsStoredProvider = {
  id: string;
  name: string | null;
  defaultModel: string | null;
  available: boolean;
  /** The scan may send it the fleet's state; without that it runs its built-in checks only. */
  approved: boolean;
};

/** How the saved provider reads when it is not among the reader's own: by name, never as a bare id if it exists. */
function storedProviderLabel(id: string, stored: AiOpsStoredProvider | null | undefined, t: T): string {
  if (!stored || stored.id !== id) return id;
  if (!stored.available || !stored.name) return t("aiOpsPage.settings.providerUnavailable", { id });
  return stored.defaultModel ? `${stored.name} · ${stored.defaultModel}` : stored.name;
}

const labelClass = UI_LABEL;
const selectClass = UI_INPUT;

export function formatAiOpsTime(iso: string | null, fallback: string, locale: "zh" | "en"): string {
  if (!iso) return fallback;
  return formatDateTime(iso, locale, fallback);
}

function isRecommendationAction(
  action: AiOpsLogRecord["actions"][number],
): action is Extract<AiOpsLogRecord["actions"][number], { requiresApproval: boolean }> {
  // A retry can carry a receipt from the previous autonomous attempt into a recommendation log.
  return "requiresApproval" in action && !action.id.endsWith(".autonomous");
}

type T = (key: string, vars?: Record<string, string | number>) => string;

export function AiOpsSummarySection({ summary, t }: { summary: AiOpsSummary; t: T }) {
  const { locale } = useI18n();
  const never = t("aiOpsPage.summary.never");
  const count = (status: string) => (summary.byStatus as Record<string, number>)[status] ?? 0;
  const byMode = Object.entries(summary.byMode).map(([k, v]) => `${t(`aiOpsPage.mode.${k}`)} ${v}`).join(" · ");
  // The two statuses without a card of their own: a scan in progress and a
  // skipped one still count, and the status filter offers both.
  const otherStatuses = (["running", "skipped"] as const).map((status) => `${t(`aiOpsPage.status.${status}`)} ${count(status)}`).join(" · ");
  const provider = summary.provider;
  return (
    <MetricPanel
      aria-label="ai-ops-summary"
      title={t("aiOpsPage.summary.title")}
      description={provider ? (
        <span className="flex flex-wrap gap-x-4 gap-y-1">
          <span>{t("aiOpsPage.summary.providerSuccessRate")}{t("common.colon")}{provider.successRate === null ? t("aiOpsPage.summary.noRate") : `${Math.round(provider.successRate * 100)}% (${provider.successes}/${provider.attempts})`}</span>
          <span>{t("aiOpsPage.summary.providerLastSuccess")}{t("common.colon")}{formatAiOpsTime(provider.lastSuccessAt, never, locale)}</span>
          {provider.retryAt ? <span>{t("aiOpsPage.summary.providerRetryAt")}{t("common.colon")}{formatAiOpsTime(provider.retryAt, never, locale)}</span> : null}
        </span>
      ) : undefined}
      columns={6}
      metrics={[
        { label: t("aiOpsPage.summary.total"), value: summary.total, detail: <span className="grid gap-0.5">{byMode ? <span>{byMode}</span> : null}<span>{otherStatuses}</span></span> },
        { label: t("aiOpsPage.status.ok"), value: count("ok"), tone: "success" },
        { label: t("aiOpsPage.status.warning"), value: count("warning"), tone: "warning" },
        { label: t("aiOpsPage.status.error"), value: count("error"), tone: "danger" },
        { label: t("aiOpsPage.summary.lastScanAt"), value: <span className="text-sm font-medium">{formatAiOpsTime(summary.lastScanAt, never, locale)}</span> },
        { label: t("aiOpsPage.summary.lastErrorAt"), value: <span className="text-sm font-medium">{formatAiOpsTime(summary.lastErrorAt, never, locale)}</span> },
      ]}
    />
  );
}

/** The page's commands, in its header: run a scan now, and read the page again. */
export function AiOpsHeaderActions({
  canManage,
  scanning,
  onTriggerScan,
  onReload,
  t,
}: {
  canManage: boolean;
  scanning: boolean;
  onTriggerScan: () => void;
  onReload: () => void;
  t: T;
}) {
  return (
    <>
      <ActionButton variant="secondary" onClick={onReload}>{t("aiOpsPage.actions.refresh")}</ActionButton>
      {canManage && (
        <ActionButton variant="primary" disabled={scanning} onClick={onTriggerScan}>
          {scanning ? t("aiOpsPage.actions.scanning") : t("aiOpsPage.actions.triggerScan")}
        </ActionButton>
      )}
    </>
  );
}

export type AiOpsLogFilters = {
  modeFilter: "all" | AiOpsMode;
  statusFilter: "all" | AiOpsStatus;
  triggerFilter: "all" | AiOpsTriggerType;
  setModeFilter: Dispatch<SetStateAction<"all" | AiOpsMode>>;
  setStatusFilter: Dispatch<SetStateAction<"all" | AiOpsStatus>>;
  setTriggerFilter: Dispatch<SetStateAction<"all" | AiOpsTriggerType>>;
};

/** What the scan history shows; it sits in the history's own panel, the list it filters. */
function AiOpsLogFilterRow({ filters, t }: { filters: AiOpsLogFilters; t: T }) {
  const { modeFilter, statusFilter, triggerFilter, setModeFilter, setStatusFilter, setTriggerFilter } = filters;
  return (
    <div className="mb-4 grid gap-3 sm:grid-cols-3">
      <label className={`${labelClass} grid gap-1`}>
        <span>{t("aiOpsPage.filter.mode")}</span>
        <select className={selectClass} value={modeFilter} onChange={(e) => setModeFilter(e.target.value as "all" | AiOpsMode)}>
          <option value="all">{t("aiOpsPage.filter.all")}</option>
          <option value="recommendation">{t("aiOpsPage.mode.recommendation")}</option>
          <option value="autonomous">{t("aiOpsPage.mode.autonomous")}</option>
        </select>
      </label>
      <label className={`${labelClass} grid gap-1`}>
        <span>{t("aiOpsPage.filter.status")}</span>
        <select className={selectClass} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as "all" | AiOpsStatus)}>
          <option value="all">{t("aiOpsPage.filter.all")}</option>
          <option value="ok">{t("aiOpsPage.status.ok")}</option>
          <option value="warning">{t("aiOpsPage.status.warning")}</option>
          <option value="error">{t("aiOpsPage.status.error")}</option>
          <option value="skipped">{t("aiOpsPage.status.skipped")}</option>
          <option value="running">{t("aiOpsPage.status.running")}</option>
        </select>
      </label>
      <label className={`${labelClass} grid gap-1`}>
        <span>{t("aiOpsPage.filter.triggerType")}</span>
        <select className={selectClass} value={triggerFilter} onChange={(e) => setTriggerFilter(e.target.value as "all" | AiOpsTriggerType)}>
          <option value="all">{t("aiOpsPage.filter.all")}</option>
          <option value="scheduled">{t("aiOpsPage.trigger.scheduled")}</option>
          <option value="manual">{t("aiOpsPage.trigger.manual")}</option>
          <option value="recommendation_followup">{t("aiOpsPage.trigger.recommendation_followup")}</option>
        </select>
      </label>
    </div>
  );
}

export function AiOpsSettingsSection({
  settings,
  providerOptions,
  storedProvider,
  editingProvider,
  canManage,
  canManageAi = false,
  savingSettings,
  setSettings,
  setEditingProvider,
  onSaveSettings,
  t,
}: {
  settings: AiOpsSettings;
  providerOptions: Array<{ id: string; name: string; defaultModel: string }>;
  storedProvider?: AiOpsStoredProvider | null;
  editingProvider: string;
  canManage: boolean;
  canManageAi?: boolean;
  savingSettings: boolean;
  setSettings: Dispatch<SetStateAction<AiOpsSettings>>;
  setEditingProvider: Dispatch<SetStateAction<string>>;
  onSaveSettings: (reauthorize?: boolean) => void;
  t: T;
}) {
  useEffect(() => {
    if (window.location.hash !== "#ai-ops-settings") return;
    const frame = requestAnimationFrame(() => document.getElementById("ai-ops-settings")?.scrollIntoView?.({ block: "start" }));
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <section id="ai-ops-settings" aria-label="ai-ops-settings" data-card className="scroll-mt-20 p-5">
      <h2 className="ui-title-section mb-4">{t("aiOpsPage.settings.title")}</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-2">
            <span className={labelClass}>{t("aiOpsPage.settings.mode")}</span>
            {canManage ? (
              <select className={selectClass} value={settings.mode} onChange={(e) => setSettings((s) => ({ ...s, mode: e.target.value as AiOpsMode }))}>
                <option value="recommendation">{t("aiOpsPage.mode.recommendation")}</option>
                <option value="autonomous">{t("aiOpsPage.mode.autonomous")}</option>
              </select>
            ) : (
              <span className="text-sm text-[var(--text-primary)]">{settings.mode === "autonomous" ? t("aiOpsPage.mode.autonomous") : t("aiOpsPage.mode.recommendation")}</span>
            )}
          </label>
          <p className="text-xs leading-5 text-[var(--text-muted)]">{t(settings.mode === "autonomous" ? "aiOpsPage.settings.autonomousScope" : "aiOpsPage.settings.modeHint")}</p>
        </div>
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-2">
            <span className={labelClass}>{t("aiOpsPage.settings.provider")}</span>
            {canManage ? (
              <select className={selectClass} value={editingProvider} onChange={(e) => setEditingProvider(e.target.value)}>
                <option value="">{t("aiOpsPage.settings.notConfigured")}</option>
                {editingProvider && !providerOptions.some((provider) => provider.id === editingProvider) && (
                  <option value={editingProvider} disabled>
                    {storedProvider?.id === editingProvider && storedProvider.available && storedProvider.name
                      ? t("aiOpsPage.settings.providerOfOther", { name: storedProviderLabel(editingProvider, storedProvider, t) })
                      : storedProviderLabel(editingProvider, storedProvider, t)}
                  </option>
                )}
                {providerOptions.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.name} · {provider.defaultModel}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-sm text-[var(--text-primary)]">{editingProvider.trim() ? storedProviderLabel(editingProvider.trim(), storedProvider, t) : t("aiOpsPage.settings.notConfigured")}</span>
            )}
          </label>
          {canManage && canManageAi && providerOptions.length === 0 ? (
            <div className="pt-0.5">
              <ButtonLink href={aiProvidersHref()} size="xs" variant="outline">
                {t("aiOpsPage.settings.configureProvider")}
              </ButtonLink>
            </div>
          ) : null}
        </div>
      </div>
      {canManage && (
        <div className="mt-4 flex justify-end gap-2">
          {editingProvider === settings.providerId && providerOptions.some((provider) => provider.id === editingProvider) && (
            <ActionButton disabled={savingSettings} onClick={() => onSaveSettings(true)}>
              {t("aiOpsPage.settings.reauthorize")}
            </ActionButton>
          )}
          <ActionButton variant="primary" disabled={savingSettings} onClick={() => onSaveSettings()}>
            {savingSettings ? t("aiOpsPage.actions.saving") : t("aiOpsPage.settings.save")}
          </ActionButton>
        </div>
      )}
    </section>
  );
}

export function AiOpsLogsSection({
  logs,
  page,
  total,
  hasMore,
  loading,
  filters,
  emptyAction,
  selectedLogId,
  setSelectedLogId,
  onPrevious,
  onNext,
  t,
}: {
  logs: AiOpsLogRecord[];
  filters: AiOpsLogFilters;
  /** Offered by the empty history (no filter set): run the first scan. */
  emptyAction?: ReactNode;
  page: number;
  total: number;
  hasMore: boolean;
  loading: boolean;
  selectedLogId: string | null;
  setSelectedLogId: (id: string) => void;
  onPrevious: () => void;
  onNext: () => void;
  t: T;
}) {
  const { locale } = useI18n();
  return (
    <section aria-label="ai-ops-logs" data-card className="relative p-5" aria-busy={loading}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="ui-title-section">{t("aiOpsPage.table.title")}</h2>
        {logs.length > 0 ? (
          <span className="text-xs text-[var(--text-muted)]">
            {t("common.pagination.range", {
              start: page * 20 + 1,
              end: page * 20 + logs.length,
              total,
            })}
          </span>
        ) : null}
      </div>
      <AiOpsLogFilterRow filters={filters} t={t} />
      {logs.length === 0 ? (
        filters.modeFilter !== "all" || filters.statusFilter !== "all" || filters.triggerFilter !== "all" ? (
          <EmptyState
            icon={<Sparkles size={20} />}
            title={t("aiOpsPage.actions.emptyFiltered")}
            action={(
              <ActionButton
                size="sm"
                variant="secondary"
                onClick={() => {
                  filters.setModeFilter("all");
                  filters.setStatusFilter("all");
                  filters.setTriggerFilter("all");
                }}
              >
                {t("common.clearFilters")}
              </ActionButton>
            )}
          />
        ) : (
          <EmptyState icon={<Sparkles size={20} />} title={t("aiOpsPage.actions.empty")} text={t("aiOpsPage.actions.emptyHint")} action={emptyAction} />
        )
      ) : (
        <div className="overflow-x-auto overscroll-x-contain" tabIndex={0}>
          <table className="w-full table-fixed text-left text-sm text-[var(--text-primary)]">
            <thead className="text-xs text-[var(--text-muted)]">
              <tr>
                <th className="w-[42%] py-2 lg:w-40">{t("aiOpsPage.table.time")}</th>
                <th className="hidden py-2 lg:table-cell">{t("aiOpsPage.table.mode")}</th>
                <th className="hidden py-2 lg:table-cell">{t("aiOpsPage.table.trigger")}</th>
                <th className="py-2">{t("aiOpsPage.table.status")}</th>
                <th className="hidden py-2 lg:table-cell">{t("aiOpsPage.table.findings")}</th>
                <th className="hidden py-2 lg:table-cell">{t("aiOpsPage.table.actions")}</th>
                <th className="hidden py-2 lg:table-cell">{t("aiOpsPage.table.duration")}</th>
                <th className="w-[34%] py-2 lg:w-24">{t("aiOpsPage.table.viewDetail")}</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((log) => (
                <tr key={log.id} className={selectedLogId === log.id ? "bg-[var(--color-action)]/10" : "hover:bg-[var(--surface-elevated)]"}>
                  <td className="py-2 pr-3 font-mono text-xs text-[var(--text-muted)]">{formatAiOpsTime(log.createdAt, "—", locale)}</td>
                  <td className="hidden whitespace-nowrap py-2 pr-3 lg:table-cell">{log.mode === "autonomous" ? t("aiOpsPage.mode.autonomous") : t("aiOpsPage.mode.recommendation")}</td>
                  <td className="hidden whitespace-nowrap py-2 pr-3 lg:table-cell">{log.triggerType === "scheduled" ? t("aiOpsPage.trigger.scheduled") : log.triggerType === "manual" ? t("aiOpsPage.trigger.manual") : t("aiOpsPage.trigger.recommendation_followup")}</td>
                  <td className="whitespace-nowrap py-2 pr-3">{t(`aiOpsPage.status.${log.status}`)}</td>
                  <td className="hidden py-2 pr-3 lg:table-cell">{log.findings.length}</td>
                  <td className="hidden py-2 pr-3 lg:table-cell">{log.actions.length}</td>
                  <td className="hidden py-2 pr-3 font-mono text-xs lg:table-cell">{log.durationMs !== null ? t("aiOpsPage.detail.durationMs", { ms: log.durationMs }) : "—"}</td>
                  <td className="py-2"><ActionButton size="sm" className="min-h-11 lg:min-h-0" variant="secondary" aria-pressed={selectedLogId === log.id} onClick={() => setSelectedLogId(log.id)}>{t("aiOpsPage.table.viewDetail")}</ActionButton></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {logs.length > 0 && (page > 0 || hasMore) ? (
        <div className="mt-4 flex items-center justify-end gap-2 border-t border-[var(--border)] pt-4">
          <ActionButton
            variant="secondary"
            size="sm"
            disabled={loading || page === 0}
            onClick={onPrevious}
          >
            {t("common.pagination.previous")}
          </ActionButton>
          <ActionButton
            variant="secondary"
            size="sm"
            disabled={loading || !hasMore}
            onClick={onNext}
          >
            {t("common.pagination.next")}
          </ActionButton>
        </div>
      ) : null}
    </section>
  );
}

export function AiOpsDetailSection({
  selectedLog,
  canManage,
  executing,
  onExecuteAction,
  t,
}: {
  selectedLog: AiOpsLogRecord;
  canManage: boolean;
  executing: string | null;
  onExecuteAction: (logId: string, actionId: string) => void;
  t: T;
}) {
  const { locale } = useI18n();
  const recommendations = [...selectedLog.actions].filter(isRecommendationAction);
  const automatic = selectedLog.actions.filter((action) => !isRecommendationAction(action));
  return (
    <section id="ai-ops-detail" aria-label="ai-ops-detail" data-card className="scroll-mt-20 p-5">
      <h2 className="ui-title-section">{t("aiOpsPage.detail.title")}</h2>
      <p className="mb-4 mt-1 text-sm text-[var(--text-secondary)]">
        {formatAiOpsTime(selectedLog.createdAt, "—", locale)} · {t(`aiOpsPage.mode.${selectedLog.mode}`)} · {t(`aiOpsPage.trigger.${selectedLog.triggerType}`)} · {t(`aiOpsPage.status.${selectedLog.status}`)}
      </p>
      {selectedLog.status !== "running" && (
        <div data-inset className="mb-4 space-y-1 p-3 text-sm [overflow-wrap:anywhere]">
          <h3 className="ui-title-group">{t("aiOpsPage.detail.analysis")}</h3>
          {selectedLog.providerHealth?.model ? (
            <p className="text-xs text-[var(--text-muted)]">{selectedLog.providerHealth.providerName} · {selectedLog.providerHealth.model}</p>
          ) : selectedLog.providerAnalysis ? (
            <p className="text-xs text-[var(--text-muted)]">{t("aiOpsPage.detail.unknownModel", { id: selectedLog.providerId ?? "—" })}</p>
          ) : null}
          <p className="whitespace-pre-wrap">{selectedLog.providerAnalysis || t("aiOpsPage.detail.rulesOnly")}</p>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <h3 className="ui-title-group mb-2">{t("aiOpsPage.detail.findings")}</h3>
          {selectedLog.findings.length === 0 ? (
            <div className="text-sm text-[var(--text-muted)]">{t("aiOpsPage.detail.findingsEmpty")}</div>
          ) : (
            <ul className="space-y-2 text-sm text-[var(--text-primary)]">
              {selectedLog.findings.map((finding) => <ScanFinding key={finding.id} finding={finding} />)}
            </ul>
          )}
        </div>
        <div className="space-y-4">
          {(automatic.length > 0 || selectedLog.mode === "autonomous") && (
            <div>
              <h3 className="ui-title-group mb-2">{t("aiOpsPage.detail.autonomousActions")}</h3>
              {!automatic.length && <p className="text-sm text-[var(--text-muted)]">{t("aiOpsPage.detail.noAutonomous")}</p>}
              <ul className="space-y-2 text-sm">
                {automatic.map((action) => (
                  <li key={action.id} data-tile className="p-3">
                    <ScanActionHeading action={action} />
                    <ActionReceipt action={action} automatic />
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(recommendations.length > 0 || selectedLog.mode === "recommendation") && (
            <div>
              <h3 className="ui-title-group mb-2">{t("aiOpsPage.detail.recommendedActions")}</h3>
              {!recommendations.length && <p className="text-sm text-[var(--text-muted)]">{t("aiOpsPage.detail.recommendedActionsEmpty")}</p>}
              <ul className="space-y-2 text-sm">
                {recommendations.map((action) => (
                  <li key={action.id} data-tile className="flex flex-wrap items-start justify-between gap-3 p-3">
                    <div>
                      <ScanActionHeading action={action} />
                      <ActionReceipt action={action} />
                    </div>
                    {canManage && !hasReceipt(action) && (
                      <RecommendationControls key={selectedLog.id} logId={selectedLog.id} action={action}
                        busy={executing !== null} onExecute={onExecuteAction} />
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
      {selectedLog.errorMessage && (
        <Notice tone="danger" title={t("aiOpsPage.detail.errorMessage")}>{selectedLog.errorMessage}</Notice>
      )}
    </section>
  );
}
