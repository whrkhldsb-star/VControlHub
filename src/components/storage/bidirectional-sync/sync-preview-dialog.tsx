import { ActionButton } from "@/components/action-button";
import { Dialog } from "@/components/ui/dialog";
import { formatBytes } from "@/lib/format/bytes";
import { useSyncJobLabels, type SyncPreview, type SyncJobRow } from "./job-model";

function PathList({ heading, total, paths }: { heading: string; total: number; paths: string[] }) {
  const { t } = useSyncJobLabels();
  if (!paths.length) return null;
  return (
    <section className="mt-3">
      <h3 className="ui-title-group">{heading}</h3>
      {total > paths.length ? <p className="text-xs text-[var(--text-muted)]">{t("filesPage.syncJobs.previewFirst", { count: paths.length })}</p> : null}
      <ul data-inset className="mt-1 max-h-48 overflow-y-auto p-2 font-mono text-xs text-[var(--text-secondary)]">
        {paths.map((path) => <li key={path} className="break-all">{path}</li>)}
      </ul>
    </section>
  );
}

/** What a run of the job would copy and delete, as the inspection of both servers found it; nothing was written. */
export function SyncPreviewDialog({ job, preview, onClose }: { job: SyncJobRow | null; preview: SyncPreview | null; onClose: () => void }) {
  const { t, endpoint } = useSyncJobLabels();
  const changes = preview?.changes;
  const deletes = Boolean(job?.deleteOrphans && job.syncType !== "BIDIRECTIONAL");
  return (
    <Dialog
      open={Boolean(job && changes)}
      onClose={onClose}
      title={t("filesPage.syncJobs.previewTitle", { name: job?.name ?? "" })}
      description={job ? <span className="break-all">{endpoint(job.sourceServer, job.sourcePath)} → {endpoint(job.targetServer, preview?.targetPath ?? job.targetPath)}</span> : undefined}
      footer={<ActionButton variant="secondary" onClick={onClose}>{t("common.close")}</ActionButton>}
    >
      {changes ? (
        <div className="text-sm text-[var(--text-secondary)]" data-testid="sync-preview">
          {changes.copyCount === 0 && changes.deleteCount === 0 ? (
            <p>{t("filesPage.syncJobs.previewNothing")}</p>
          ) : (
            <>
              <p>{t("filesPage.syncJobs.previewCopies", { count: changes.copyCount, size: formatBytes(changes.bytes) })}</p>
              <p>{deletes ? t("filesPage.syncJobs.previewDeletes", { count: changes.deleteCount }) : t("filesPage.syncJobs.previewNoDeletes")}</p>
            </>
          )}
          <PathList heading={t("filesPage.syncJobs.previewCopyHeading")} total={changes.copyCount} paths={changes.copies} />
          <PathList heading={t("filesPage.syncJobs.previewDeleteHeading")} total={changes.deleteCount} paths={changes.deletions} />
          <p className="mt-3 text-xs text-[var(--text-muted)]">{t("filesPage.syncJobs.previewNote")}</p>
        </div>
      ) : null}
    </Dialog>
  );
}
