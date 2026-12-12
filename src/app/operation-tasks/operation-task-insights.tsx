import { SurfacePanel } from "@/components/page-shell";
import { StatusBadge } from "@/components/status-badge";
import { getOperationTaskTitle } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import type { OperationTaskFailureSummary, OperationTaskSourceSummary } from "@/lib/operation-task/dto";

export function OperationTaskInsights({
  taskCount,
  sourceLabels,
  sourceSummary,
  failureSummary,
}: {
  taskCount: number;
  sourceLabels: Record<string, string>;
  sourceSummary: OperationTaskSourceSummary[];
  failureSummary: OperationTaskFailureSummary[];
}) {
  const { t } = useI18n();
  const totalFailures = failureSummary.reduce((total, item) => total + item.total, 0);

  return (
    <details data-card="" className="group">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium text-[var(--text-primary)]">
        <span>{t("operationTasksPage.insights.toggle")}</span>
        <span className="text-xs font-normal text-[var(--text-muted)]">
          {t("operationTasksPage.insights.summary", { sources: sourceSummary.length, failures: totalFailures })}
        </span>
      </summary>
      <div className="space-y-4 border-t border-[var(--border-subtle)] p-4">
        <section aria-label={t("operationTasks.summary.sourceGroup")}>
          <SurfacePanel
            title={t("operationTasks.summary.sourceGroup")}
            description={t("operationTasks.summary.sourceGroupDesc")}
            actions={<span className="text-xs text-[var(--text-muted)]">{t("operationTasksPage.summary.totalCount", { count: taskCount })}</span>}
          >
            {sourceSummary.length === 0 ? (
              <p className="mt-3 text-sm text-[var(--text-muted)]">{t("operationTasks.summary.noSources")}</p>
            ) : (
              <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {sourceSummary.map((item) => (
                  <div key={item.source} data-inset className="px-3 py-3">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-sm font-medium text-[var(--text-primary)]">{sourceLabels[item.source] ?? item.source}</span>
                      <span className="text-xs text-[var(--text-muted)]">{t("operationTasksPage.summary.grandTotal", { count: item.total })}</span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2 text-xs text-[var(--text-secondary)]">
                      <span>{t("operationTasksPage.summary.needProcess", { count: item.attention })}</span>
                      <span>{t("operationTasksPage.summary.failed", { count: item.failed })}</span>
                      <span>{t("operationTasksPage.summary.running", { count: item.running })}</span>
                      <span>{t("operationTasksPage.summary.pending", { count: item.pending })}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </SurfacePanel>
        </section>
        {failureSummary.length > 0 && (
          <section data-card="" aria-label={t("operationTasks.summary.failureGroup")} className="p-4">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <h2 className="ui-title-section">{t("operationTasks.summary.failureGroup")}</h2>
                <p className="mt-1 text-xs text-[var(--text-muted)]">{t("operationTasksPage.failures.desc")}</p>
              </div>
              <div className="text-xs text-[var(--text-muted)]">{t("operationTasksPage.failures.totalCount", { count: totalFailures })}</div>
            </div>
            <div className="mt-4 grid gap-3 lg:grid-cols-2">
              {failureSummary.map((item) => (
                <div data-inset="" key={item.reason} className="px-3 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-[var(--text-primary)]">{item.reason}</span>
                    <StatusBadge tone="danger">{t("operationTasksPage.failures.itemCount", { count: item.total })}</StatusBadge>
                  </div>
                  <p className="mt-2 text-xs text-[var(--text-muted)]">
                    {t("operationTasksPage.failures.sourceAndLatest", {
                      sources: item.sources.map((source) => sourceLabels[source] ?? source).join(t("common.listSeparator")),
                      title: getOperationTaskTitle(t, { source: item.latestTaskId.split(":")[0] ?? "", title: item.latestTitle }),
                    })}
                  </p>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </details>
  );
}
