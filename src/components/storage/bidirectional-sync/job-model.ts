import { useI18n } from "@/lib/i18n/use-locale";

export type MirrorPreview = { revision: string; targetCount: number; deletions: number; percent: number; highLoss: boolean; targetPath: string };

export type ServerOption = { id: string; name: string; host: string | null };

export type SyncJobRow = {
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
  cancelRequestedAt: string | null;
  sourceServer: ServerOption | null;
  targetServer: ServerOption | null;
};

export type ReportPayload = {
  report: {
    summary: {
      raw?: string;
      mode: string;
      transferredFiles: number;
      durationSec: number | null;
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

/** A job as its edit dialog holds it. The two servers are fixed: a job on other servers is another job. */
export type SyncJobDraft = {
  id: string;
  name: string;
  sourcePath: string;
  targetPath: string;
  schedule: string;
  compress: boolean;
  deleteOrphans: boolean;
  job: SyncJobRow;
};

export const SCHEDULES = [
  { value: "manual", key: "filesPage.syncJobs.schedule.manual" },
  { value: "every:15m", key: "filesPage.syncJobs.schedule.every15m" },
  { value: "every:1h", key: "filesPage.syncJobs.schedule.every1h" },
  { value: "every:6h", key: "filesPage.syncJobs.schedule.every6h" },
  { value: "every:24h", key: "filesPage.syncJobs.schedule.every24h" },
] as const;

export function directionKey(type: string, deletes: boolean) {
  return type === "BIDIRECTIONAL" ? "filesPage.syncJobs.both" : deletes ? "filesPage.syncJobs.forwardExact" : "filesPage.syncJobs.forward";
}

export function useSyncJobLabels() {
  const { t, locale } = useI18n();
  const endpoint = (server: ServerOption | null | undefined, path: string) => {
    const label = !server
      ? t("filesPage.syncJobs.unknownServer")
      : server.host && server.host !== server.name
        ? `${server.name} (${server.host})`
        : server.name;
    return `${label}:${path}`;
  };
  return { t, locale, endpoint };
}
