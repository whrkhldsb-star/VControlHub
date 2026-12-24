import { t } from "@/lib/i18n/service-translations";
import { isBidirectionalSyncType } from "./bidirectional";

export type SyncLogRow = {
  id: string;
  status: string;
  filesScanned: number;
  filesTransferred: number;
  filesDeleted: number;
  bytesTransferred: string;
  durationMs: number;
  errorMessage: string | null;
  startedAt: string;
  completedAt: string | null;
};

/** What a job's report adds to its last result: the latest runs and, for a two-way job, what becomes of a file both sides changed. */
export function buildSyncReportView({ syncType, logs }: { syncType: string; logs: SyncLogRow[] }) {
  return {
    history: logs.slice(0, 10),
    conflictHints: isBidirectionalSyncType(syncType)
      ? [
          t("backend.sync.report.hint.newerWins"),
          t("backend.sync.report.hint.noDeletes"),
          t("backend.sync.report.hint.offline"),
        ]
      : [],
  };
}
