import { decodeStructuredMessage, localizeStructuredMessage } from "@/lib/i18n/structured-message";
import { sshFailureKind } from "@/lib/ssh/host-key-error";
import { SYNC_CANCELLED_RESULT } from "@/lib/sync/cancel";
import { syncResultLabel } from "../sync-result-label";
import { useSyncJobLabels, type SyncJobRow } from "./job-model";

export function SyncFailure({ job, reason }: { job: SyncJobRow; reason: string }) {
  const { t, locale } = useSyncJobLabels();
  if (reason === SYNC_CANCELLED_RESULT) return <p>{syncResultLabel(reason, t)}</p>;
  // A run refused by one of its servers stored the sentence that names the side, the server, the directory and why.
  const structured = decodeStructuredMessage(reason);
  const sentence = structured && localizeStructuredMessage(structured, locale);
  if (structured && sentence) {
    const detail = structured.params?.detail;
    return (
      <div className="mt-1 break-words text-[var(--text-secondary)]">
        <p>{sentence}</p>
        {detail && !structured.code.startsWith("backend.stored.sync.checkFailed.") ? (
          <details className="mt-1">
            <summary className="cursor-pointer">{t("storagePage.syncTechnicalDetails")}</summary>
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{detail}</p>
          </details>
        ) : null}
      </div>
    );
  }
  const match = /^\[(source|target)\] ([\s\S]+)/.exec(reason);
  const detail = match?.[2] ?? reason;
  const source = match?.[1] === "source";
  const server = source ? job.sourceServer : job.targetServer;
  const endpoint = match
    ? `${t(source ? "filesPage.syncJobs.source" : "filesPage.syncJobs.target")} ${server?.name ?? t("filesPage.syncJobs.unknownServer")}`
    : t("storagePage.syncBothServers");
  const timeout = sshFailureKind(detail) === "timeout";
  const message = timeout && !match ? t("storagePage.syncUnknownTimeout")
    : t(timeout ? "storagePage.syncSshTimeout" : "storagePage.syncCheckEndpoint", { endpoint });
  return (
    <div className="mt-1 break-words text-[var(--text-secondary)]">
      <p>{message}</p>
      <details className="mt-1">
        <summary className="cursor-pointer">{t("storagePage.syncTechnicalDetails")}</summary>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{detail}</p>
      </details>
    </div>
  );
}

export function SyncJobResult({ job, error }: { job: SyncJobRow; error?: string | null }) {
  const { t } = useSyncJobLabels();
  const result = job.lastSyncResult;
  if (!result) return null;
  if (result.startsWith("Failed: ") && !result.startsWith("Failed: reclaimed stale RUNNING")) {
    return <SyncFailure job={job} reason={error ?? job.lastSyncError ?? result.slice("Failed: ".length)} />;
  }
  const partial = /^Partial: forward completed \((\d+) files, .+?\); reverse failed: ([\s\S]+?)\. Bidirectional sync is not transactional\.$/.exec(result);
  if (partial) {
    return <>
      <p className="mt-1">{t("storagePage.syncReverseFailed", { files: Number(partial[1]) })}</p>
      <SyncFailure job={job} reason={error ?? partial[2]!} />
    </>;
  }
  return <p className="mt-1 text-[var(--text-secondary)]">{syncResultLabel(result, t)}</p>;
}
