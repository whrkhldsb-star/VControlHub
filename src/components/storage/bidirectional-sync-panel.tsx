"use client";

import { useCallback, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { syncEndpointsOverlap } from "@/lib/sync/bidirectional";
import { ActionButton } from "@/components/action-button";
import { Dialog } from "@/components/ui/dialog";
import { Notice } from "@/components/ui-primitives";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { api } from "@/lib/http/api-client";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { confirmationHeaders, mirrorConfirmation } from "@/lib/operations/confirmation";
import { clearIfUnchanged } from "@/lib/ui/form-draft";
import {
  directionKey, useSyncJobLabels, type MirrorPreview, type ReportPayload,
  type ServerOption, type SyncJobDraft, type SyncJobRow, type SyncPreview,
} from "./bidirectional-sync/job-model";
import { SyncJobEditFields, SyncJobForm, useSyncJobDraft } from "./bidirectional-sync/sync-job-form";
import { SyncJobList } from "./bidirectional-sync/sync-job-list";
import { SyncPreviewDialog } from "./bidirectional-sync/sync-preview-dialog";

function useSyncJobManager(servers: ServerOption[]) {
  const { t, endpoint } = useSyncJobLabels();
  // One job action at a time; its refusal is said above the list (an edit's, in the edit dialog).
  const { run, busyKey: busyId, error: actionError, setError: setActionError } = useAsyncAction();
  const [pendingDelete, setPendingDelete] = useState<{ id: string; label: string } | null>(null);
  // A run that deletes on its target is confirmed against the target it names.
  const [pendingDestructive, setPendingDestructive] = useState<{ kind: "create" | "run" | "edit"; id?: string; target: string; preview?: MirrorPreview; renew?: boolean } | null>(null);
  const [pendingCancel, setPendingCancel] = useState<{ id: string; label: string } | null>(null);
  const [editing, setEditing] = useState<SyncJobDraft | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const draft = useSyncJobDraft(servers);
  const { sameEndpoint, targetPath } = draft;
  // Poll while a run is in progress so its result appears without a reload.
  const [hasRunning, setHasRunning] = useState(false);
  const [report, setReport] = useState<{ job: SyncJobRow; data: ReportPayload["report"] } | null>(null);
  const [preview, setPreview] = useState<{ job: SyncJobRow; data: SyncPreview } | null>(null);

  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const fetchJobs = useCallback(async (signal: AbortSignal) => {
    const url = cursor ? `/api/sync-jobs?cursor=${encodeURIComponent(cursor)}` : "/api/sync-jobs";
    const data = await api.get<{ jobs?: SyncJobRow[]; nextCursor?: string | null }>(url, { signal });
    return { jobs: data.jobs ?? [], nextCursor: data.nextCursor, cursor };
  }, [cursor]);
  const { data, loading, error: loadError, refresh: load } = useResourcePolling({
    key: cursor ?? "",
    fetcher: fetchJobs,
    onSuccess: ({ jobs }) => setHasRunning(jobs.some((job) => job.status === "RUNNING")),
    intervalSeconds: hasRunning ? 5 : 0,
    errorFallback: t("filesPage.syncJobs.loadFailed"),
  });
  const jobs = data?.cursor === cursor ? data?.jobs ?? [] : [];
  const reportJob = jobs.find(job => job.id === report?.job.id);
  const reportCurrent = report && reportJob && reportJob.status === report.job.status
    && reportJob.lastSyncAt === report.job.lastSyncAt && reportJob.lastSyncResult === report.job.lastSyncResult
    && reportJob.sourcePath === report.job.sourcePath && reportJob.targetPath === report.job.targetPath
    && reportJob.syncType === report.job.syncType;
  const currentReport = reportCurrent ? report.data : null;
  const error = actionError ?? loadError;

  const createJob = async (confirmedDelete = false) => {
    const {
      name, setName, sourceServerId, targetServerId, sourcePath, syncType, schedule,
      exactMirror, draftTarget, setDeleteOrphans, compress,
    } = draft;
    setActionError(null);
    if (sameEndpoint) {
      setActionError(t("filesPage.syncJobs.sameEndpoint"));
      return;
    }
    if (exactMirror && !confirmedDelete) {
      setPendingDestructive({ kind: "create", target: draftTarget });
      return;
    }
    await run("create", async () => {
      await api.post("/api/sync-jobs", {
        name: name.trim() || t("filesPage.syncJobs.defaultName"),
        sourceServerId,
        targetServerId,
        sourcePath,
        targetPath,
        syncType,
        schedule: schedule === "manual" ? null : schedule,
        deleteOrphans: exactMirror,
        compress,
      });
      clearIfUnchanged(setName, name, "");
      // The next job starts as a plain copy again; deletion is opted into per job.
      setDeleteOrphans(false);
      await load();
    }, { fallback: t("filesPage.syncJobs.createFailed") });
    setPendingDestructive(null);
  };

  // A refused start is recorded on the job, and another tab may have started it: the list is read again either way.
  const runJob = async (id: string, preview?: MirrorPreview) => {
    await run(id, async () => {
      try {
        if (preview) await api.post(`/api/sync-jobs/${id}/run`, undefined, {
          headers: confirmationHeaders(mirrorConfirmation, preview.revision, preview.highLoss),
        });
        else await api.post(`/api/sync-jobs/${id}/run`);
      } finally {
        await load();
      }
    }, { fallback: t("filesPage.syncJobs.runFailed") });
    setPendingDestructive(null);
  };

  const requestRun = async (job: SyncJobRow) => {
    if (job.deleteOrphans) {
      await run(job.id, async () => {
        try {
          const preview = await api.post<MirrorPreview>(`/api/sync-jobs/${job.id}/run?preview=1`);
          setPendingDestructive({ kind: "run", id: job.id, target: endpoint(job.targetServer, preview.targetPath), preview });
        } catch (cause) {
          await load();
          throw cause;
        }
      }, { fallback: t("filesPage.syncJobs.runFailed") });
      return;
    }
    void runJob(job.id);
  };

  const cancelJob = async (id: string) => {
    await run(`cancel-${id}`, async () => {
      await api.patch(`/api/sync-jobs/${id}`, { action: "cancel" });
      await load();
    }, { fallback: t("filesPage.syncJobs.cancelFailed") });
    setPendingCancel(null);
  };

  const openEdit = (job: SyncJobRow) => {
    setEditError(null);
    setEditing({
      id: job.id,
      name: job.name,
      sourcePath: job.sourcePath,
      targetPath: job.targetPath,
      schedule: job.schedule || "manual",
      compress: Boolean(job.compress),
      deleteOrphans: job.deleteOrphans,
      job,
    });
  };

  const editMirror = editing?.job.syncType === "MIRROR";
  const editDeletes = Boolean(editing && editMirror && editing.deleteOrphans);
  const editTarget = editing ? endpoint(editing.job.targetServer, editing.targetPath.trim()) : "";
  const editSameEndpoint = Boolean(editing && editing.job.sourceServer && editing.job.targetServer && syncEndpointsOverlap({
    sourceServerId: editing.job.sourceServer.id,
    targetServerId: editing.job.targetServer.id,
    sourcePath: editing.sourcePath,
    targetPath: editing.targetPath,
  }));

  const saveEdit = async (confirmedDelete = false) => {
    if (!editing) return;
    const { job } = editing;
    setEditError(null);
    if (editSameEndpoint) {
      setEditError(t("filesPage.syncJobs.sameEndpoint"));
      return;
    }
    const targetChanged = editing.targetPath.trim() !== job.targetPath;
    // Deleting on the target is confirmed against the target it will act on, when it is switched on or moved.
    if (editDeletes && (!job.deleteOrphans || targetChanged) && !confirmedDelete) {
      setPendingDestructive({ kind: "edit", id: job.id, target: editTarget });
      return;
    }
    const nextSchedule = editing.schedule === "manual" ? null : editing.schedule;
    const body: Record<string, unknown> = {};
    if (editing.name.trim() && editing.name.trim() !== job.name) body.name = editing.name.trim();
    if (editing.sourcePath.trim() !== job.sourcePath) body.sourcePath = editing.sourcePath.trim();
    if (targetChanged) body.targetPath = editing.targetPath.trim();
    if (nextSchedule !== (job.schedule || null)) body.schedule = nextSchedule;
    if (editing.compress !== Boolean(job.compress)) body.compress = editing.compress;
    if (editMirror && editing.deleteOrphans !== job.deleteOrphans) body.deleteOrphans = editing.deleteOrphans;
    if (Object.keys(body).length === 0) {
      setEditing(null);
      setPendingDestructive(null);
      return;
    }
    await run(`edit-${job.id}`, async () => {
      await api.patch(`/api/sync-jobs/${job.id}`, body);
      setEditing(null);
      await load();
    }, { fallback: t("filesPage.syncJobs.editFailed"), onError: setEditError });
    setPendingDestructive(null);
  };

  return {
    t, endpoint, run, busyId, pendingDelete, setPendingDelete, pendingDestructive,
    setPendingDestructive, pendingCancel, setPendingCancel, editing, setEditing, editError, draft,
    sameEndpoint, targetPath, report, setReport, preview, setPreview, pages, setPages, cursor, data,
    loading, load, jobs, currentReport, error, createJob, runJob, requestRun, cancelJob, openEdit,
    editMirror, editDeletes, editTarget, editSameEndpoint, saveEdit,
  };
}

export function BidirectionalSyncPanel({ servers, canManage }: { canManage: boolean; servers: ServerOption[] }) {
  const {
    t, endpoint, run, busyId, pendingDelete, setPendingDelete, pendingDestructive,
    setPendingDestructive, pendingCancel, setPendingCancel, editing, setEditing, editError, draft,
    sameEndpoint, targetPath, report, setReport, preview, setPreview, pages, setPages, cursor, data,
    loading, load, jobs, currentReport, error, createJob, runJob, requestRun, cancelJob, openEdit,
    editMirror, editDeletes, editTarget, editSameEndpoint, saveEdit,
  } = useSyncJobManager(servers);

  /** What a run would copy and delete, read from both servers; nothing is written on either. */
  const openPreview = async (job: SyncJobRow) => {
    await run(`pre-${job.id}`, async () => {
      const data = await api.post<SyncPreview>(`/api/sync-jobs/${job.id}/run?preview=1&rehearse=1`);
      setPreview({ job, data });
    }, { fallback: t("filesPage.syncJobs.previewFailed") });
  };

  /** Ask the run to stop. The runner ends the transfer and cleans up; the list shows it a few seconds later. */
  const patchSchedule = async (id: string, next: string) => {
    await run(`sch-${id}`, async () => {
      await api.patch(`/api/sync-jobs/${id}`, { schedule: next === "manual" ? null : next });
      await load();
    }, { fallback: t("filesPage.syncJobs.scheduleFailed") });
  };

  const openReport = async (id: string) => {
    const job = jobs.find(row => row.id === id);
    if (!job) return;
    await run(`rep-${id}`, async () => {
      const data = await api.get<ReportPayload>(`/api/sync-jobs/${id}/report`);
      setReport({ job, data: data.report });
    }, { fallback: t("filesPage.syncJobs.reportFailed") });
  };

  const removeJob = async (id: string) => {
    await run(id, async () => {
      await api.delete(`/api/sync-jobs/${id}`);
      if (report?.job.id === id) setReport(null);
      await load();
    }, { fallback: t("filesPage.syncJobs.deleteFailed") });
    setPendingDelete(null);
  };

  return (
    <div className="space-y-4">
      {error ? (
        <Notice tone="danger" compact>{error}</Notice>
      ) : null}

      {canManage && servers.length > 0 ? (
        <SyncJobForm servers={servers} draft={draft} busyId={busyId} onCreate={() => void createJob()} />
      ) : (
        <Notice tone="info">{t(canManage ? "filesPage.syncJobs.needServers" : "filesPage.syncJobs.readOnly")}</Notice>
      )}
      <ActionButton size="sm" variant="secondary" disabled={loading} onClick={() => void load()}>
        {t("filesPage.syncJobs.refresh")}
      </ActionButton>
      {canManage && sameEndpoint ? (
        <p className="text-xs text-[var(--warning)]">{t("filesPage.syncJobs.sameEndpoint")}</p>
      ) : canManage && servers.length === 1 && !targetPath.trim() ? (
        <p className="text-xs text-[var(--text-muted)]">{t("filesPage.syncJobs.targetPathRequired")}</p>
      ) : null}

      <SyncJobList
        jobs={jobs}
        loading={loading}
        busyId={busyId}
        canManage={canManage}
        reportJobId={report?.job.id ?? null}
        report={currentReport}
        patchSchedule={patchSchedule}
        openReport={openReport}
        requestRun={requestRun}
        openPreview={openPreview}
        openEdit={openEdit}
        onCancel={(job) => setPendingCancel({ id: job.id, label: job.name?.trim() || job.id })}
        onDelete={(job) => setPendingDelete({ id: job.id, label: job.name?.trim() || job.id })}
      />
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
      <ConfirmDialog
        open={Boolean(pendingCancel)}
        title={t("filesPage.syncJobs.cancelConfirmTitle")}
        description={t("filesPage.syncJobs.cancelConfirm", { name: pendingCancel?.label ?? "" })}
        cancelLabel={t("common.cancel")}
        confirmLabel={t("filesPage.syncJobs.cancel")}
        busy={Boolean(pendingCancel && busyId === `cancel-${pendingCancel.id}`)}
        onCancel={() => setPendingCancel(null)}
        onConfirm={() => {
          if (pendingCancel) void cancelJob(pendingCancel.id);
        }}
      />
      <SyncPreviewDialog job={preview?.job ?? null} preview={preview?.data ?? null} onClose={() => setPreview(null)} />
      {/* Hidden while the delete confirmation is up, so the two dialogs never stack. */}
      <Dialog
        open={Boolean(editing) && !pendingDestructive}
        onClose={() => setEditing(null)}
        busy={Boolean(editing && busyId === `edit-${editing.id}`)}
        title={t("filesPage.syncJobs.editTitle")}
        description={editing ? <span className="break-all">{t(directionKey(editing.job.syncType, editDeletes), { source: endpoint(editing.job.sourceServer, editing.sourcePath), target: editTarget })}</span> : undefined}
        footer={<>
          <ActionButton variant="secondary" disabled={Boolean(editing && busyId === `edit-${editing.id}`)} onClick={() => setEditing(null)}>{t("common.cancel")}</ActionButton>
          <ActionButton
            loading={Boolean(editing && busyId === `edit-${editing.id}`)}
            disabled={!editing || !editing.name.trim() || !editing.sourcePath.trim() || !editing.targetPath.trim() || editSameEndpoint}
            onClick={() => void saveEdit()}>
            {t("common.save")}
          </ActionButton>
        </>}
      >
        {editing ? (
          <SyncJobEditFields
            editing={editing}
            setEditing={setEditing}
            editMirror={editMirror}
            editDeletes={editDeletes}
            editTarget={editTarget}
            editSameEndpoint={editSameEndpoint}
            editError={editError}
          />
        ) : null}
      </Dialog>
      <ConfirmDialog
        open={Boolean(pendingDestructive)}
        title={t("filesPage.syncJobs.deleteOrphansConfirmTitle")}
        description={
          <>
            <span className="block">{t(pendingDestructive?.kind === "run" ? "filesPage.syncJobs.deleteOrphansConfirmRun" : "filesPage.syncJobs.deleteOrphansConfirmCreate")}</span>
            <span className="mt-2 block break-all font-mono text-[var(--danger)]" data-testid="sync-delete-target">{pendingDestructive?.target ?? ""}</span>
            {pendingDestructive?.preview && <span className="mt-2 block">{t("filesPage.syncJobs.lossPreview", {
              count: pendingDestructive.preview.deletions, total: pendingDestructive.preview.targetCount, percent: pendingDestructive.preview.percent,
            })}</span>}
            {pendingDestructive?.preview?.highLoss && <span className="block">{t("filesPage.syncJobs.lossThreshold")}</span>}
            <span className="mt-2 block">{t("filesPage.syncJobs.deleteOrphansConfirmNote")}</span>
          </>
        }
        cancelLabel={t("common.cancel")}
        confirmLabel={t(pendingDestructive?.preview?.highLoss ? (pendingDestructive.renew ? "filesPage.syncJobs.approveLoss" : "filesPage.syncJobs.reviewLoss") : pendingDestructive?.kind === "run" ? "filesPage.syncJobs.deleteOrphansConfirmRunAction" : pendingDestructive?.kind === "edit" ? "filesPage.syncJobs.deleteOrphansConfirmEditAction" : "filesPage.syncJobs.deleteOrphansConfirmCreateAction")}
        busy={Boolean(pendingDestructive && busyId === (pendingDestructive.kind === "run" ? pendingDestructive.id : pendingDestructive.kind === "edit" ? `edit-${pendingDestructive.id}` : "create"))}
        onCancel={() => setPendingDestructive(null)}
        onConfirm={() => {
          if (!pendingDestructive) return;
          if (pendingDestructive.preview?.highLoss && !pendingDestructive.renew) setPendingDestructive({ ...pendingDestructive, renew: true });
          else if (pendingDestructive.kind === "run" && pendingDestructive.id && pendingDestructive.preview) void runJob(pendingDestructive.id, pendingDestructive.preview);
          else if (pendingDestructive.kind === "edit") void saveEdit(true);
          else void createJob(true);
        }}
      />
    </div>
  );
}
