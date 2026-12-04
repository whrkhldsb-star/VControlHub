"use client";

import { useCallback, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { useI18n } from "@/lib/i18n/use-locale";
import { syncEndpointsOverlap } from "@/lib/sync/bidirectional";
import { UI_INPUT } from "@/lib/ui/classes";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { formatDateTime } from "@/lib/datetime/format";
import { clearIfUnchanged } from "@/lib/ui/form-draft";
import { EmptyState } from "@/components/page-shell";
import { RefreshCw } from "@/components/icons";

import { syncResultLabel } from "./sync-result-label";

type ServerOption = { id: string; name: string; host: string | null };

type SyncJobRow = {
  id: string;
  name: string;
  syncType: string;
  status: string;
  sourcePath: string;
  targetPath: string;
  schedule: string | null;
  deleteOrphans: boolean;
  compress?: boolean;
  lastSyncAt: string | null;
  lastSyncResult: string | null;
  sourceServer: ServerOption | null;
  targetServer: ServerOption | null;
};

type ReportPayload = {
  report: {
    summary: {
      mode: string;
      transferredFiles: number;
      durationSec: number;
      notes: string[];
      legs: { direction: string; transferredFiles: number }[];
    } | null;
    conflictHints: string[];
    history: {
      id: string;
      status: string;
      filesTransferred: number;
      durationMs: number;
      startedAt: string;
      errorMessage: string | null;
    }[];
  };
};

const SCHEDULES = [
  { value: "manual", key: "filesPage.syncJobs.schedule.manual" },
  { value: "every:15m", key: "filesPage.syncJobs.schedule.every15m" },
  { value: "every:1h", key: "filesPage.syncJobs.schedule.every1h" },
  { value: "every:6h", key: "filesPage.syncJobs.schedule.every6h" },
  { value: "every:24h", key: "filesPage.syncJobs.schedule.every24h" },
] as const;

function syncTypeLabel(t: (key: string) => string, value: string): string {
  return value === "BIDIRECTIONAL" ? t("filesPage.syncJobs.type.bidirectional") : value === "MIRROR" ? t("filesPage.syncJobs.type.mirror") : value;
}

function scheduleLabel(t: (key: string) => string, value: string): string {
  const option = SCHEDULES.find((item) => item.value === value);
  return option ? t(option.key) : value;
}

export function BidirectionalSyncPanel({ servers, canManage }: { canManage: boolean; servers: ServerOption[] }) {
  const { t, locale } = useI18n();
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; label: string } | null>(null);
  const [name, setName] = useState("");
  const [sourceServerId, setSourceServerId] = useState(servers[0]?.id ?? "");
  const [targetServerId, setTargetServerId] = useState(servers[1]?.id ?? servers[0]?.id ?? "");
  const [sourcePath, setSourcePath] = useState("/data/share");
  const [targetPath, setTargetPath] = useState(servers.length === 1 ? "" : "/data/share");
  const [syncType, setSyncType] = useState<"MIRROR" | "BIDIRECTIONAL">("BIDIRECTIONAL");
  const [schedule, setSchedule] = useState("manual");
  // Both were sent as false with no control (A4-34): a MIRROR job never removed orphans.
  const [deleteOrphans, setDeleteOrphans] = useState(false);
  const [compress, setCompress] = useState(false);
  // Poll while a run is in progress so its result appears without a reload.
  const [hasRunning, setHasRunning] = useState(false);
  const [reportJobId, setReportJobId] = useState<string | null>(null);
  const [report, setReport] = useState<ReportPayload["report"] | null>(null);

  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const fetchJobs = useCallback(async () => {
    const data = await api.get<{ jobs?: SyncJobRow[]; nextCursor?: string | null }>(`/api/sync-jobs${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    const jobs = data.jobs ?? [];
    setHasRunning(jobs.some((job) => job.status === "RUNNING"));
    return { jobs, nextCursor: data.nextCursor, cursor };
  }, [cursor]);
  const getLoadError = useCallback(
    (cause: unknown) => getErrorMessage(cause, t("filesPage.syncJobs.loadFailed")),
    [t],
  );
  const { data, loading, error: loadError, refresh: load } = useResourcePolling({
    fetcher: fetchJobs,
    intervalSeconds: hasRunning ? 5 : 0,
    getErrorMessage: getLoadError,
  });
  const jobs = data?.cursor === cursor ? data?.jobs ?? [] : [];
  const error = actionError ?? loadError;

  const endpoint = (server: ServerOption | null | undefined, path: string) => {
    const label = !server
      ? t("filesPage.syncJobs.unknownServer")
      : server.host && server.host !== server.name
        ? `${server.name} (${server.host})`
        : server.name;
    return `${label}:${path}`;
  };

  const sameEndpoint =
    Boolean(sourceServerId) &&
    syncEndpointsOverlap({ sourceServerId, targetServerId, sourcePath, targetPath });

  const createJob = async () => {
    setActionError(null);
    if (sameEndpoint) {
      setActionError(t("filesPage.syncJobs.sameEndpoint"));
      return;
    }
    setBusyId("create");
    try {
      await api.post("/api/sync-jobs", {
        name: name.trim() || t("filesPage.syncJobs.defaultName"),
        sourceServerId,
        targetServerId,
        sourcePath,
        targetPath,
        syncType,
        schedule: schedule === "manual" ? null : schedule,
        deleteOrphans: syncType === "MIRROR" && deleteOrphans,
        compress,
      });
      clearIfUnchanged(setName, name, "");
      await load();
    } catch (e) {
      setActionError(getErrorMessage(e, t("filesPage.syncJobs.createFailed")));
    } finally {
      setBusyId(null);
    }
  };

  const runJob = async (id: string) => {
    setBusyId(id);
    setActionError(null);
    try {
      await api.post(`/api/sync-jobs/${id}/run`);
      await load();
    } catch (e) {
      setActionError(getErrorMessage(e, t("filesPage.syncJobs.runFailed")));
    } finally {
      setBusyId(null);
    }
  };

  const patchSchedule = async (id: string, next: string) => {
    setBusyId(`sch-${id}`);
    setActionError(null);
    try {
      await api.patch(`/api/sync-jobs/${id}`, { schedule: next === "manual" ? null : next });
      await load();
    } catch (e) {
      setActionError(getErrorMessage(e, t("filesPage.syncJobs.scheduleFailed")));
    } finally {
      setBusyId(null);
    }
  };

  const openReport = async (id: string) => {
    setBusyId(`rep-${id}`);
    setActionError(null);
    try {
      const data = await api.get<ReportPayload>(`/api/sync-jobs/${id}/report`);
      setReportJobId(id);
      setReport(data.report);
    } catch (e) {
      setActionError(getErrorMessage(e, t("filesPage.syncJobs.reportFailed")));
    } finally {
      setBusyId(null);
    }
  };

  const removeJob = async (id: string) => {
    setBusyId(id);
    setActionError(null);
    try {
      await api.delete(`/api/sync-jobs/${id}`);
      if (reportJobId === id) {
        setReportJobId(null);
        setReport(null);
      }
      await load();
    } catch (e) {
      setActionError(getErrorMessage(e, t("filesPage.syncJobs.deleteFailed")));
    } finally {
      setBusyId(null);
      setPendingDelete(null);
    }
  };

  return (
    <div className="space-y-4">
      {error ? (
        <Notice tone="danger" compact>{error}</Notice>
      ) : null}

      {canManage && servers.length > 0 ? <>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
            {t("filesPage.syncJobs.namePlaceholder")}
            <input
              className={UI_INPUT}
              placeholder={t("filesPage.syncJobs.namePlaceholder")}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
            {t("filesPage.syncJobs.typeLabel")}
            <select
              className={UI_INPUT}
              value={syncType}
              onChange={(e) => setSyncType(e.target.value as "MIRROR" | "BIDIRECTIONAL")}
            >
              <option value="BIDIRECTIONAL">{t("filesPage.syncJobs.type.bidirectional")}</option>
              <option value="MIRROR">{t("filesPage.syncJobs.type.mirror")}</option>
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
            {t("filesPage.syncJobs.scheduleLabel")}
            <select className={UI_INPUT} value={schedule} onChange={(e) => setSchedule(e.target.value)}>
              {SCHEDULES.map((s) => (
                <option key={s.value} value={s.value}>
                  {t(s.key)}
                </option>
              ))}
            </select>
          </label>
          <div className="flex min-w-0 flex-col justify-end gap-1 text-xs text-[var(--text-secondary)]">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={compress} onChange={(e) => setCompress(e.target.checked)} />
              {t("filesPage.syncJobs.compress")}
            </label>
            <label className="flex items-center gap-2" title={t("filesPage.syncJobs.deleteOrphansHint")}>
              <input type="checkbox" checked={syncType === "MIRROR" && deleteOrphans} disabled={syncType !== "MIRROR"} onChange={(e) => setDeleteOrphans(e.target.checked)} />
              {t("filesPage.syncJobs.deleteOrphans")}
            </label>
          </div>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
            {t("filesPage.syncJobs.source")}
            <select
              className={UI_INPUT}
              value={sourceServerId}
              onChange={(e) => setSourceServerId(e.target.value)}
            >
              {servers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
            {t("filesPage.syncJobs.sourcePath")}
            <input
              className={UI_INPUT}
              value={sourcePath}
              onChange={(e) => setSourcePath(e.target.value)}
              placeholder="/data/share"
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
            {t("filesPage.syncJobs.target")}
            <select
              className={UI_INPUT}
              value={targetServerId}
              onChange={(e) => setTargetServerId(e.target.value)}
            >
              {servers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
            {t("filesPage.syncJobs.targetPath")}
            <input
              className={UI_INPUT}
              value={targetPath}
              onChange={(e) => setTargetPath(e.target.value)}
              placeholder="/data/replica"
            />
          </label>
        </div>
        <p data-inset className="break-all p-2 text-xs">{t(syncType === "MIRROR" ? "filesPage.syncJobs.forward" : "filesPage.syncJobs.both", { source: endpoint(servers.find(s => s.id === sourceServerId), sourcePath), target: endpoint(servers.find(s => s.id === targetServerId), targetPath) })}</p>
        <ActionButton size="sm" variant="secondary"
          disabled={
            !sourcePath.trim() || !targetPath.trim() || !sourceServerId ||
            !targetServerId ||
            sameEndpoint ||
            busyId === "create" ||
            servers.length === 0
          }
          onClick={() => void createJob()}>
          {busyId === "create" ? t("filesPage.syncJobs.creating") : t("filesPage.syncJobs.create")}
        </ActionButton>
      </> : <Notice tone="info">{t(canManage ? "filesPage.syncJobs.needServers" : "filesPage.syncJobs.readOnly")}</Notice>}
      <ActionButton size="sm" variant="secondary" disabled={loading} onClick={() => void load()}>
        {t("filesPage.syncJobs.refresh")}
      </ActionButton>
      {canManage && sameEndpoint ? (
        <p className="text-xs text-[var(--warning)]">{t("filesPage.syncJobs.sameEndpoint")}</p>
      ) : canManage && servers.length === 1 && !targetPath.trim() ? (
        <p className="text-xs text-[var(--text-muted)]">{t("filesPage.syncJobs.targetPathRequired")}</p>
      ) : null}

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
                    {syncTypeLabel(t, job.syncType)} · {getDomainStatusLabel(t, job.status)} · {scheduleLabel(t, job.schedule || "manual")}
                    {job.deleteOrphans ? ` · ${t("filesPage.syncJobs.deleteOrphansOn")}` : ""}
                    {job.compress ? ` · ${t("filesPage.syncJobs.compressOn")}` : ""}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {canManage && <select
                    className={`${UI_INPUT} !py-1 !text-sm`}
                    aria-label={t("filesPage.syncJobs.scheduleLabel")}
                    value={job.schedule || "manual"}
                    disabled={busyId === `sch-${job.id}`}
                    onChange={(e) => void patchSchedule(job.id, e.target.value)}
                  >
                    {SCHEDULES.map((s) => (
                      <option key={s.value} value={s.value}>
                        {t(s.key)}
                      </option>
                    ))}
                  </select>}
                  <ActionButton size="sm" variant="secondary" 
                    disabled={busyId === `rep-${job.id}`}
                    onClick={() => void openReport(job.id)}>
                    {t("filesPage.syncJobs.report")}
                  </ActionButton>
                  {canManage && <>
                  <ActionButton size="sm" variant="secondary"
                    disabled={busyId === job.id || job.status === "RUNNING"}
                    onClick={() => void runJob(job.id)}>
                    {t("filesPage.syncJobs.run")}
                  </ActionButton>
                  <ActionButton size="sm" variant="secondary" 
                    disabled={busyId === job.id}
                    onClick={() => setPendingDelete({ id: job.id, label: job.name?.trim() || job.id })}>
                    {t("filesPage.syncJobs.delete")}
                  </ActionButton>
                  </>}
                </div>
              </div>
              <p className="mt-1 text-[var(--text-muted)]">
                {t(job.syncType === "MIRROR" ? "filesPage.syncJobs.forward" : "filesPage.syncJobs.both", { source: endpoint(job.sourceServer, job.sourcePath), target: endpoint(job.targetServer, job.targetPath) })}
              </p>
              {job.lastSyncResult ? (
                <p className="mt-1 text-[var(--text-secondary)]">{syncResultLabel(job.lastSyncResult, t)}</p>
              ) : null}
              {reportJobId === job.id && report ? (
                <div data-inset className="mt-2 p-2">
                  <p className="font-medium text-[var(--text-primary)]">
                    {t("filesPage.syncJobs.reportTitle")}
                  </p>
                  {report.summary ? (
                    <p className="mt-1 text-[var(--text-secondary)]">
                      {t("filesPage.syncJobs.summaryLine", { mode: report.summary.mode, files: report.summary.transferredFiles, seconds: report.summary.durationSec })}
                    </p>
                  ) : null}
                  {report.summary && report.summary.notes.length > 0 ? (
                    // `notes` carries the run's own explanation — "reverse leg
                    // failed: …" for a partial two-way run, "error: …" for a failed
                    // one. It was parsed, returned by the API and typed here, but
                    // never rendered, so the report panel showed "mirror: 0 files /
                    // 0s" with no hint of why.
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
                      {report.history.slice(0, 5).map((h) => (
                        <p key={h.id} className="text-[var(--text-secondary)]">
                          {formatDateTime(h.startedAt, locale)} · {getDomainStatusLabel(t, h.status)} · {t("filesPage.syncJobs.historyLine", { files: h.filesTransferred, seconds: Math.round(h.durationMs / 1000) })}
                          {h.errorMessage ? ` · ${h.errorMessage}` : ""}
                        </p>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))
        )}
      </div>
      {pages.length > 0 && <ActionButton size="sm" onClick={() => setPages(p => p.slice(0, -1))}>{t("storagePage.syncPrevious")}</ActionButton>}
      {data?.cursor === cursor && data?.nextCursor && <ActionButton size="sm" onClick={() => setPages(p => [...p, data.nextCursor!])}>{t("storagePage.syncNext")}</ActionButton>}
      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title={t("filesPage.syncJobs.delete")}
        description={t("filesPage.syncJobs.deleteConfirm", { name: pendingDelete?.label ?? "" })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("filesPage.syncJobs.delete")}
        busy={Boolean(pendingDelete && busyId === pendingDelete.id)}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          if (pendingDelete) void removeJob(pendingDelete.id);
        }}
      />
    </div>
  );
}
