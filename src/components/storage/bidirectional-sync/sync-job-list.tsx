import { UI_INPUT } from "@/lib/ui/classes";
import { RowActions } from "@/components/row-actions-menu";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { formatDateTime } from "@/lib/datetime/format";
import { EmptyState } from "@/components/page-shell";
import { RefreshCw } from "@/components/icons";
import { SyncFailure, SyncJobResult } from "./sync-failure";
import { directionKey, SCHEDULES, useSyncJobLabels, type ReportPayload, type SyncJobRow } from "./job-model";

function syncTypeLabel(t: (key: string) => string, value: string): string {
  return value === "BIDIRECTIONAL" ? t("filesPage.syncJobs.type.bidirectional") : value === "MIRROR" ? t("filesPage.syncJobs.type.mirror") : value;
}

function scheduleLabel(t: (key: string) => string, value: string): string {
  const option = SCHEDULES.find((item) => item.value === value);
  return option ? t(option.key) : value;
}

function jobStatusLabel(t: ReturnType<typeof useSyncJobLabels>["t"], status: string) {
  if (status === "IDLE") return t("storagePage.syncIdle");
  return getDomainStatusLabel(t, status === "ERROR" ? "FAILED" : status);
}

type SyncJobListProps = {
  jobs: SyncJobRow[];
  loading: boolean;
  canManage: boolean;
  busyId: string | null;
  reportJobId: string | null;
  report: ReportPayload["report"] | null;
  patchSchedule: (id: string, next: string) => Promise<void>;
  openReport: (id: string) => Promise<void>;
  requestRun: (job: SyncJobRow) => Promise<void>;
  /** Rehearse a run: what it would copy and delete, nothing written. */
  openPreview: (job: SyncJobRow) => Promise<void>;
  openEdit: (job: SyncJobRow) => void;
  onCancel: (job: SyncJobRow) => void;
  onDelete: (job: SyncJobRow) => void;
};

export function SyncJobList({
  jobs, loading, canManage, busyId, reportJobId, report,
  patchSchedule, openReport, requestRun, openPreview, openEdit, onCancel, onDelete,
}: SyncJobListProps) {
  const { t, locale, endpoint } = useSyncJobLabels();
  return (
    <div className="space-y-2">
      {loading ? (
        <p className="text-xs text-[var(--text-muted)]">{t("filesPage.syncJobs.loading")}</p>
      ) : jobs.length === 0 ? (
        <EmptyState icon={<RefreshCw size={20} />} text={t("filesPage.syncJobs.empty")} />
      ) : (
        jobs.map((job) => (
          <div
            key={job.id}
            data-card className="p-0 px-3 py-2 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="font-medium text-[var(--text-primary)]">{job.name}</span>
                <span className="ml-2 text-[var(--text-muted)]">
                  {syncTypeLabel(t, job.syncType)} · {jobStatusLabel(t, job.status)} · {scheduleLabel(t, job.schedule || "manual")}
                  {job.deleteOrphans && job.syncType !== "BIDIRECTIONAL" ? ` · ${t("filesPage.syncJobs.deleteOrphansOn")}` : ""}
                  {job.compress ? ` · ${t("filesPage.syncJobs.compressOn")}` : ""}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {canManage && <select
                  className={`${UI_INPUT} !py-1 !text-sm`}
                  aria-label={t("filesPage.syncJobs.scheduleLabel")}
                  value={job.schedule || "manual"}
                  disabled={job.status === "RUNNING" || busyId === `sch-${job.id}`}
                  onChange={(e) => void patchSchedule(job.id, e.target.value)}
                >
                  {job.schedule && !SCHEDULES.some(s => s.value === job.schedule) && (
                    <option value={job.schedule}>{job.schedule}</option>
                  )}
                  {SCHEDULES.map((s) => (
                    <option key={s.value} value={s.value}>
                      {t(s.key)}
                    </option>
                  ))}
                </select>}
                <RowActions
                  name={job.name}
                  primary={canManage ? (job.status === "RUNNING" ? {
                    label: job.cancelRequestedAt ? t("filesPage.syncJobs.cancelling") : t("filesPage.syncJobs.cancel"),
                    onSelect: () => onCancel(job), disabled: Boolean(job.cancelRequestedAt), busy: busyId === `cancel-${job.id}`,
                  } : { label: t("filesPage.syncJobs.run"), onSelect: () => void requestRun(job), busy: busyId === job.id }) : {
                    label: t("filesPage.syncJobs.report"), onSelect: () => void openReport(job.id), busy: busyId === `rep-${job.id}`,
                  }}
                  items={[
                    canManage && {
                      label: t("filesPage.syncJobs.preview"), onSelect: () => void openPreview(job), busy: busyId === `pre-${job.id}`,
                      disabled: job.syncType === "BIDIRECTIONAL" || job.status === "RUNNING",
                      note: job.syncType === "BIDIRECTIONAL" ? t("filesPage.syncJobs.previewTwoWay") : job.status === "RUNNING" ? t("filesPage.syncJobs.previewWhileRunning") : undefined,
                    },
                    canManage && { label: t("filesPage.syncJobs.report"), onSelect: () => void openReport(job.id), busy: busyId === `rep-${job.id}` },
                    canManage && {
                      label: t("filesPage.syncJobs.edit"), onSelect: () => openEdit(job), busy: busyId === `edit-${job.id}`,
                      disabled: job.status === "RUNNING", note: job.status === "RUNNING" ? t("filesPage.syncJobs.editWhileRunning") : undefined,
                    },
                    canManage && { label: t("filesPage.syncJobs.delete"), danger: true, onSelect: () => onDelete(job), disabled: job.status === "RUNNING" || busyId === job.id },
                  ]}
                />
              </div>
            </div>
            <p className="mt-1 text-[var(--text-muted)]">
              {t(directionKey(job.syncType, job.deleteOrphans), { source: endpoint(job.sourceServer, job.sourcePath), target: endpoint(job.targetServer, job.targetPath) })}
            </p>
            {job.cancelRequestedAt ? (
              <p className="mt-1 text-[var(--text-secondary)]">{t("filesPage.syncJobs.result.cancelRequested")}</p>
            ) : job.lastSyncResult ? (
              <SyncJobResult job={job} error={reportJobId === job.id ? report?.history[0]?.errorMessage : null} />
            ) : null}
            {reportJobId === job.id && report ? (
              <div data-inset className="mt-2 p-2">
                <p className="font-medium text-[var(--text-primary)]">
                  {t("filesPage.syncJobs.reportTitle")}
                </p>
                {report.summary && report.summary.durationSec !== null && !report.history.length ? (
                  <p className="mt-1 text-[var(--text-secondary)]">
                    {t("filesPage.syncJobs.summaryLine", { mode: syncTypeLabel(t, job.syncType), files: report.summary.transferredFiles, seconds: report.summary.durationSec })}
                  </p>
                ) : null}
                {report.summary && report.summary.notes.length > 0 && !report.summary.raw?.startsWith("Partial:") ? (
                  <ul className="mt-1 list-disc pl-4 text-[var(--text-secondary)]">
                    {report.summary.notes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                ) : null}
                {report.conflictHints.length > 0 ? (
                  <ul className="mt-1 list-disc pl-4 text-[var(--text-muted)]">
                    {report.conflictHints.map((h) => (
                      <li key={h}>{h}</li>
                    ))}
                  </ul>
                ) : null}
                {report.history.length > 0 ? (
                  <div className="mt-2 space-y-1">
                    <p className="text-[var(--text-muted)]">{t("filesPage.syncJobs.history")}</p>
                    {report.history.slice(0, 5).map((h, index) => (
                      <div key={h.id} className="text-[var(--text-secondary)]">
                        <p>{formatDateTime(h.startedAt, locale)} · {getDomainStatusLabel(t, h.status)} · {t("filesPage.syncJobs.historyLine", { files: h.filesTransferred, seconds: Math.round(h.durationMs / 1000) })}</p>
                        {h.errorMessage && (index > 0 || !job.lastSyncResult) && <SyncFailure job={job} reason={h.errorMessage} />}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ))
      )}
    </div>
  );
}
