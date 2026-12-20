import { t } from "@/lib/i18n/service-translations";

/**
 * Parse / build human + structured sync run reports for the UI panel.
 */
export type SyncLegReport = {
  direction: "forward" | "reverse" | "one-way";
  transferredFiles: number;
  totalFiles: number;
  totalSize: number;
};

export type SyncRunReport = {
  mode: "mirror" | "bidirectional";
  legs: SyncLegReport[];
  transferredFiles: number;
  durationSec: number | null;
  notes: string[];
  raw: string;
};

const BI_RE =
  /Bidirectional OK:\s*A→B\s+(\d+)\s+files\s*\/\s*B→A\s+(\d+)\s+files;\s*total\s+(\d+)\s+transferred,\s*(\d+)s/i;
const ONE_RE = /Success:\s*(\d+)\s+files,\s*([^,]+),\s*(\d+)s/i;
/** executeSyncJob's message when the forward leg landed but the reverse one failed. */
const PARTIAL_RE =
  /Partial:\s*forward completed\s*\((\d+)\s+files,[^,]+,\s*(\d+)s\);\s*reverse failed:\s*([\s\S]+)/i;
const FAIL_RE = /Failed:\s*(.+)/i;

export function parseSyncResultMessage(raw: string | null | undefined): SyncRunReport | null {
  const text = (raw ?? "").trim();
  if (!text) return null;

  const bi = text.match(BI_RE);
  if (bi) {
    const fwd = Number(bi[1]);
    const rev = Number(bi[2]);
    const total = Number(bi[3]);
    const sec = Number(bi[4]);
    return {
      mode: "bidirectional",
      legs: [
        {
          direction: "forward",
          transferredFiles: fwd,
          totalFiles: fwd,
          totalSize: 0,
        },
        {
          direction: "reverse",
          transferredFiles: rev,
          totalFiles: rev,
          totalSize: 0,
        },
      ],
      transferredFiles: total,
      durationSec: sec,
      notes: [
        t("backend.sync.report.note.newerWins"),
        t("backend.sync.report.note.noOrphanDelete"),
        t("backend.sync.report.note.concurrentEdits"),
      ],
      raw: text,
    };
  }

  // Before ONE_RE/FAIL_RE: a partial run transferred real files, and falling
  // through to the generic branch reported "0 files" next to a message saying
  // otherwise.
  const partial = text.match(PARTIAL_RE);
  if (partial) {
    const fwd = Number(partial[1]);
    return {
      mode: "bidirectional",
      legs: [
        { direction: "forward", transferredFiles: fwd, totalFiles: fwd, totalSize: 0 },
        { direction: "reverse", transferredFiles: 0, totalFiles: 0, totalSize: 0 },
      ],
      transferredFiles: fwd,
      durationSec: Number(partial[2]),
      notes: [
        `reverse leg failed: ${partial[3]!.trim().slice(0, 300)}`,
        "the forward leg is already applied — bidirectional sync is not transactional",
      ],
      raw: text,
    };
  }

  const one = text.match(ONE_RE);
  if (one) {
    return {
      mode: "mirror",
      legs: [
        {
          direction: "one-way",
          transferredFiles: Number(one[1]),
          totalFiles: Number(one[1]),
          totalSize: 0,
        },
      ],
      transferredFiles: Number(one[1]),
      durationSec: Number(one[3]),
      notes: ["one-way source → target"],
      raw: text,
    };
  }

  const fail = text.match(FAIL_RE);
  if (fail) {
    return {
      mode: "mirror",
      legs: [],
      transferredFiles: 0,
      durationSec: null,
      notes: [],
      raw: text,
    };
  }

  return {
    mode: "mirror",
    legs: [],
    transferredFiles: 0,
    durationSec: null,
    notes: [text.slice(0, 400)],
    raw: text,
  };
}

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

export function buildSyncReportView(input: {
  syncType: string;
  lastSyncResult: string | null;
  logs: SyncLogRow[];
}) {
  const parsed = parseSyncResultMessage(input.lastSyncResult);
  if (parsed && !parsed.legs.length && input.syncType.toUpperCase() === "BIDIRECTIONAL") {
    parsed.mode = "bidirectional";
  }
  const latest = input.logs[0] ?? null;
  if (parsed && latest?.status === "FAILED") {
    parsed.durationSec = Math.round(latest.durationMs / 1000);
    parsed.transferredFiles = latest.filesTransferred;
  }
  return {
    syncType: input.syncType,
    summary: parsed,
    latestLog: latest,
    history: input.logs.slice(0, 10),
    conflictHints:
      input.syncType.toUpperCase() === "BIDIRECTIONAL"
        ? [
            t("backend.sync.report.hint.newerWins"),
            t("backend.sync.report.hint.noDeletes"),
            t("backend.sync.report.hint.offline"),
          ]
        : [],
  };
}
