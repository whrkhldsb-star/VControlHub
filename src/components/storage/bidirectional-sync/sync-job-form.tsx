import { useState } from "react";
import { syncEndpointsOverlap } from "@/lib/sync/bidirectional";
import { UI_INPUT } from "@/lib/ui/classes";
import { ActionButton } from "@/components/action-button";
import { Notice } from "@/components/ui-primitives";
import { directionKey, SCHEDULES, useSyncJobLabels, type ServerOption, type SyncJobDraft } from "./job-model";

export function useSyncJobDraft(servers: ServerOption[]) {
  const { endpoint } = useSyncJobLabels();
  const [name, setName] = useState("");
  const [sourceServerId, setSourceServerId] = useState(servers[0]?.id ?? "");
  const [targetServerId, setTargetServerId] = useState(servers[1]?.id ?? servers[0]?.id ?? "");
  const [sourcePath, setSourcePath] = useState("/data/share");
  const [targetPath, setTargetPath] = useState(servers.length === 1 ? "" : "/data/share");
  const [syncType, setSyncType] = useState<"MIRROR" | "BIDIRECTIONAL">("BIDIRECTIONAL");
  const [schedule, setSchedule] = useState("manual");
  // Off by default, and honored as set: a one-way mirror only deletes what the
  // source lacks when this box is ticked.
  const [deleteOrphans, setDeleteOrphans] = useState(false);
  const [compress, setCompress] = useState(false);

  const sameEndpoint =
    Boolean(sourceServerId) &&
    syncEndpointsOverlap({ sourceServerId, targetServerId, sourcePath, targetPath });

  const exactMirror = syncType === "MIRROR" && deleteOrphans;
  const draftTarget = endpoint(servers.find((s) => s.id === targetServerId), targetPath.trim());

  return {
    name, setName, sourceServerId, setSourceServerId, targetServerId, setTargetServerId,
    sourcePath, setSourcePath, targetPath, setTargetPath, syncType, setSyncType,
    schedule, setSchedule, deleteOrphans, setDeleteOrphans, compress, setCompress,
    sameEndpoint, exactMirror, draftTarget,
  };
}

type CreateFormProps = {
  servers: ServerOption[];
  draft: ReturnType<typeof useSyncJobDraft>;
  busyId: string | null;
  onCreate: () => void;
};

export function SyncJobForm({ servers, draft, busyId, onCreate }: CreateFormProps) {
  const { t, endpoint } = useSyncJobLabels();
  const {
    name, setName, sourceServerId, setSourceServerId, targetServerId, setTargetServerId,
    sourcePath, setSourcePath, targetPath, setTargetPath, syncType, setSyncType,
    schedule, setSchedule, deleteOrphans, setDeleteOrphans, compress, setCompress,
    sameEndpoint, exactMirror, draftTarget,
  } = draft;

  return (
    <>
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
      <p data-inset className="break-all p-2 text-xs">{t(directionKey(syncType, exactMirror), { source: endpoint(servers.find(s => s.id === sourceServerId), sourcePath), target: endpoint(servers.find(s => s.id === targetServerId), targetPath) })}</p>
      {exactMirror ? (
        <Notice tone="danger" compact>{t("filesPage.syncJobs.deleteOrphansWarning", { target: draftTarget })}</Notice>
      ) : null}
      <ActionButton size="sm" variant="secondary"
        disabled={
          !sourcePath.trim() || !targetPath.trim() || !sourceServerId ||
          !targetServerId ||
          sameEndpoint ||
          busyId === "create" ||
          servers.length === 0
        }
        onClick={onCreate}>
        {busyId === "create" ? t("filesPage.syncJobs.creating") : t("filesPage.syncJobs.create")}
      </ActionButton>
    </>
  );
}

type EditFieldsProps = {
  editing: SyncJobDraft;
  setEditing: (draft: SyncJobDraft) => void;
  editMirror: boolean;
  editDeletes: boolean;
  editTarget: string;
  editSameEndpoint: boolean;
  editError: string | null;
};

export function SyncJobEditFields({
  editing, setEditing, editMirror, editDeletes, editTarget, editSameEndpoint, editError,
}: EditFieldsProps) {
  const { t } = useSyncJobLabels();
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)] sm:col-span-2">
        {t("filesPage.syncJobs.namePlaceholder")}
        <input className={UI_INPUT} value={editing.name} maxLength={120} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
        {t("filesPage.syncJobs.sourcePath")}
        <input className={UI_INPUT} value={editing.sourcePath} onChange={(e) => setEditing({ ...editing, sourcePath: e.target.value })} />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
        {t("filesPage.syncJobs.targetPath")}
        <input className={UI_INPUT} value={editing.targetPath} onChange={(e) => setEditing({ ...editing, targetPath: e.target.value })} />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-[var(--text-secondary)]">
        {t("filesPage.syncJobs.scheduleLabel")}
        <select className={UI_INPUT} value={editing.schedule} onChange={(e) => setEditing({ ...editing, schedule: e.target.value })}>
          {SCHEDULES.map((s) => <option key={s.value} value={s.value}>{t(s.key)}</option>)}
          {SCHEDULES.some((s) => s.value === editing.schedule) ? null : <option value={editing.schedule}>{editing.schedule}</option>}
        </select>
      </label>
      <div className="flex min-w-0 flex-col justify-end gap-1 text-xs text-[var(--text-secondary)]">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={editing.compress} onChange={(e) => setEditing({ ...editing, compress: e.target.checked })} />
          {t("filesPage.syncJobs.compress")}
        </label>
        <label className="flex items-center gap-2" title={t("filesPage.syncJobs.deleteOrphansHint")}>
          <input type="checkbox" checked={editDeletes} disabled={!editMirror} onChange={(e) => setEditing({ ...editing, deleteOrphans: e.target.checked })} />
          {t("filesPage.syncJobs.deleteOrphans")}
        </label>
      </div>
      <p className="text-xs text-[var(--text-muted)] sm:col-span-2">{t("filesPage.syncJobs.editServersHint")}</p>
      {editDeletes ? <Notice tone="danger" compact className="sm:col-span-2">{t("filesPage.syncJobs.deleteOrphansWarning", { target: editTarget })}</Notice> : null}
      {editSameEndpoint ? <p className="text-xs text-[var(--warning)] sm:col-span-2">{t("filesPage.syncJobs.sameEndpoint")}</p> : null}
      {editError ? <Notice tone="danger" compact className="sm:col-span-2">{editError}</Notice> : null}
    </div>
  );
}
