"use client";

import { useCallback, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { syncEndpointsOverlap } from "@/lib/sync/bidirectional";
import { getErrorMessage } from "@/lib/http/error-message";
import { ActionButton } from "@/components/action-button";
import { Dialog } from "@/components/ui/dialog";
import { Notice } from "@/components/ui-primitives";
import { api } from "@/lib/http/api-client";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { clearIfUnchanged } from "@/lib/ui/form-draft";
import {
  directionKey, useSyncJobLabels, type MirrorPreview, type ReportPayload,
  type ServerOption, type SyncJobDraft, type SyncJobRow,
} from "./bidirectional-sync/job-model";
import { SyncJobEditFields, SyncJobForm, useSyncJobDraft } from "./bidirectional-sync/sync-job-form";
import { SyncJobList } from "./bidirectional-sync/sync-job-list";

export function BidirectionalSyncPanel({ servers, canManage }: { canManage: boolean; servers: ServerOption[] }) {
  const { t, endpoint } = useSyncJobLabels();
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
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
        deleteOrphans: exactMirror,
        compress,
      });
      clearIfUnchanged(setName, name, "");
      // The next job starts as a plain copy again; deletion is opted into per job.
      setDeleteOrphans(false);
      await load();
    } catch (e) {
      setActionError(getErrorMessage(e, t("filesPage.syncJobs.createFailed")));
    } finally {
      setBusyId(null);
      setPendingDestructive(null);
    }
  };

  const runJob = async (id: string, preview?: MirrorPreview) => {
    setBusyId(id);
    setActionError(null);
    try {
      if (preview) await api.post(`/api/sync-jobs/${id}/run`, undefined, { headers: {
        "x-mirror-revision": preview.revision, "x-mirror-high-loss": preview.highLoss ? "1" : "0",
      } });
      else await api.post(`/api/sync-jobs/${id}/run`);
      await load();
    } catch (e) {
      setActionError(getErrorMessage(e, t("filesPage.syncJobs.runFailed")));
    } finally {
      setBusyId(null);
      setPendingDestructive(null);
    }
  };

  const requestRun = async (job: SyncJobRow) => {
    // Two-way jobs never delete, whatever an older row has stored.
    if (job.deleteOrphans && job.syncType.toUpperCase() !== "BIDIRECTIONAL") {
      setBusyId(job.id); setActionError(null);
      try {
        const preview = await api.post<MirrorPreview>(`/api/sync-jobs/${job.id}/run?preview=1`);
        setPendingDestructive({ kind: "run", id: job.id, target: endpoint(job.targetServer, preview.targetPath), preview });
      } catch (cause) { setActionError(getErrorMessage(cause, t("filesPage.syncJobs.runFailed"))); }
      finally { setBusyId(null); }
      return;
    }
    void runJob(job.id);
  };

  /** Ask the run to stop. The runner ends the transfer and cleans up; the list shows it a few seconds later. */
  const cancelJob = async (id: string) => {
    setBusyId(`cancel-${id}`);
    setActionError(null);
    try {
      await api.patch(`/api/sync-jobs/${id}`, { action: "cancel" });
      await load();
    } catch (e) {
      setActionError(getErrorMessage(e, t("filesPage.syncJobs.cancelFailed")));
    } finally {
      setBusyId(null);
      setPendingCancel(null);
    }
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
      deleteOrphans: job.syncType !== "BIDIRECTIONAL" && job.deleteOrphans,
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
    setBusyId(`edit-${job.id}`);
    try {
      await api.patch(`/api/sync-jobs/${job.id}`, body);
      setEditing(null);
      await load();
    } catch (e) {
      setEditError(getErrorMessage(e, t("filesPage.syncJobs.editFailed")));
    } finally {
      setBusyId(null);
      setPendingDestructive(null);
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
        reportJobId={reportJobId}
        report={report}
        patchSchedule={patchSchedule}
        openReport={openReport}
        requestRun={requestRun}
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
