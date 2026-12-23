"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { X, RefreshCw } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { EmptyState } from "@/components/page-shell";
import { ActionButton } from "@/components/action-button";
import { IconButton, Notice, ProgressBar } from "@/components/ui-primitives";
import { formatBytes } from "@/lib/format/bytes";
import { useToast } from "@/components/toast-provider";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { useI18n } from "@/lib/i18n/use-locale";
import type {
  FileOperationInput,
  FileOperationResult,
} from "@/lib/files/operation-schema";
import { randomId } from "@/lib/ui/random-id";
import { formatDateTime } from "@/lib/datetime/format";
import { fileOperationLabel, fileOperationProgress, type LabelledFileOperation } from "./file-operation-label";

export async function submitFileOperation(
  input: Omit<FileOperationInput, "requestId">,
  requestId = randomId(),
) {
  const result = await api.post<{ id: string }>("/api/files/operations", { ...input, requestId });
  window.dispatchEvent(new CustomEvent("file-operations-changed", { detail: { id: result.id } }));
  return result;
}

const OPEN_TASKS = "file-operations-open";

/** Opens the list of file tasks from anywhere on the page: the message that a task was queued, a phone's toolbar. */
export function openFileOperations() {
  window.dispatchEvent(new Event(OPEN_TASKS));
}

/** How many tasks run and how far their bytes are; null where none counts bytes. */
export type FileOperationState = { active: number; percent: number | null };

type Job = LabelledFileOperation & {
  id: string;
  status: string;
  createdAt?: string;
  progress: string | null;
  /** A copy or move to another node: bytes so far of the indexed total. */
  bytes?: { done: number; total: number } | null;
  errorMessage: string | null;
  result?: { items?: FileOperationResult[] } | null;
  cancelRequested?: boolean;
  retry?: FileOperationInput | null;
};

const ACTIVE = ["PENDING", "RUNNING"];

/** Why a task of one item failed, said at once; of several, the list below tells each. */
function onlyFailure(job: Job): string | null {
  const items = job.result?.items ?? [];
  return items.length === 1 ? items[0]!.error ?? null : null;
}

async function fetchOperations(signal: AbortSignal) {
  const { jobs } = await api.get<{ jobs?: Job[] }>("/api/files/operations", { signal });
  return jobs ?? [];
}

/**
 * Background copy / move / delete jobs. Polls while a job runs (or the list
 * is open), refreshes the listing when one finishes and says how it went in a
 * toast — the list opens only when asked, through `trigger` or `openFileOperations`.
 */
export function FileOperationTasks({ trigger, onState }: {
  /** Told how many tasks run, for a place outside the panel this stands in. */
  onState?: (state: FileOperationState) => void;
  /** Renders the control that opens the task list; `active` counts running jobs, `percent` their bytes so far. */
  trigger: (state: { active: number; open: () => void; percent: number | null }) => ReactNode;
}) {
  const { t, locale } = useI18n();
  const { addToast } = useToast();
  const [open, setOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [watching, setWatching] = useState(false);
  const known = useRef(new Set<string>());
  const seenActive = useRef(new Set<string>());
  const restored = useRef(false);
  const retries = useRef(new Map<string, string>());
  const enabled = open || watching;

  const { data, error: loadError, refresh } = useResourcePolling({
    fetcher: fetchOperations,
    enabled,
    // Recover running jobs after reload. Already finished jobs are history, unless submitted here.
    initialFetchWhenDisabled: true,
    intervalSeconds: 2.5,
    maxBackoffSeconds: 30,
    pauseWhenHidden: false,
    getErrorMessage: (cause) => getErrorMessage(cause, t("common.requestFailed")),
    onSuccess(listed) {
      for (const job of listed) {
        if (ACTIVE.includes(job.status)) {
          seenActive.current.add(job.id);
          continue;
        }
        if (known.current.has(job.id)) continue;
        known.current.add(job.id);
        const watched = seenActive.current.has(job.id);
        if (!restored.current && !watched) continue;
        window.dispatchEvent(new Event("file-operation-completed"));
        if (!watched) continue;
        const failed = job.status !== "COMPLETED" && job.status !== "SUCCEEDED"
          || (job.result?.items ?? []).some((item) => item.state === "error");
        addToast(failed ? "warning" : "success", t(failed ? "filesPage.drive.taskIncomplete" : "filesPage.drive.taskDone", { what: fileOperationLabel(t, job) }));
      }
      restored.current = true;
      setWatching(listed.some((job) => ACTIVE.includes(job.status)));
      setActionError(null);
    },
  });
  const jobs = data ?? [];
  const running = jobs.filter((job) => ACTIVE.includes(job.status));
  const active = running.length;
  const measured = running.flatMap((job) => (job.bytes && job.bytes.total > 0 ? [job.bytes] : []));
  const percent = measured.length
    ? Math.floor((100 * measured.reduce((sum, bytes) => sum + Math.min(bytes.done, bytes.total), 0)) / measured.reduce((sum, bytes) => sum + bytes.total, 0))
    : null;
  const error = actionError ?? loadError;

  useEffect(() => { onState?.({ active, percent }); }, [active, percent, onState]);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(OPEN_TASKS, show);
    return () => window.removeEventListener(OPEN_TASKS, show);
  }, []);

  useEffect(() => {
    const changed = (event: Event) => {
      // A job submitted here is watched even if it finishes before the next poll.
      const id = (event as CustomEvent<{ id?: string } | undefined>).detail?.id;
      if (id) seenActive.current.add(id);
      setWatching(true);
      if (enabled) void refresh();
    };
    window.addEventListener("file-operations-changed", changed);
    return () => window.removeEventListener("file-operations-changed", changed);
  }, [enabled, refresh]);

  return (
    <>
      {trigger({ active, open: () => setOpen(true), percent })}
      <Dialog size="xl" open={open} onClose={() => setOpen(false)} title={t("fileOperations.tasks")}>
        {error ? (
          <Notice tone="danger" action={{ label: t("storageUpload.retry"), onClick: () => void refresh() }}>
            {error}
          </Notice>
        ) : null}
        {!jobs.length ? (
          <EmptyState text={t("fileOperations.empty")} />
        ) : (
          <ul className="divide-y divide-[var(--border-subtle)]">
            {jobs.map((job) => (
              <li key={job.id} className="py-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="break-words font-medium text-[var(--text-primary)]">{fileOperationLabel(t, job)}</p>
                    <p className="text-xs text-[var(--text-muted)]">
                      {[t(`fileOperations.status.${job.status}`), ACTIVE.includes(job.status) && fileOperationProgress(t, job.progress), job.createdAt && formatDateTime(job.createdAt, locale)]
                        .filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  {ACTIVE.includes(job.status) ? (
                    <IconButton
                      label={t("common.cancel")}
                      title={t("fileOperations.cancelNotice")}
                      disabled={busy === job.id || job.cancelRequested}
                      onClick={async () => {
                        setBusy(job.id);
                        try {
                          await api.patch("/api/files/operations", { id: job.id });
                          await refresh();
                        } catch (cause) {
                          setActionError(getErrorMessage(cause, t("common.requestFailed")));
                        } finally {
                          setBusy(null);
                        }
                      }}
                    >
                      <X size={16} aria-hidden />
                    </IconButton>
                  ) : null}
                </div>
                {job.bytes && job.bytes.total > 0 ? (
                  <div className="mt-2 flex items-center gap-2">
                    <ProgressBar value={job.bytes.done} max={job.bytes.total} height="sm" className="flex-1"
                      label={t("filesPage.transfer.bytes", { done: formatBytes(job.bytes.done), total: formatBytes(job.bytes.total) })} />
                    <span className="shrink-0 text-xs tabular-nums text-[var(--text-muted)]">
                      {t("filesPage.transfer.bytes", { done: formatBytes(job.bytes.done), total: formatBytes(job.bytes.total) })}
                    </span>
                  </div>
                ) : null}
                {job.retry ? (
                  <ActionButton
                    size="sm"
                    variant="outline"
                    icon={<RefreshCw aria-hidden />}
                    className="mt-2"
                    disabled={busy === job.id}
                    onClick={async () => {
                      setBusy(job.id);
                      const requestId = retries.current.get(job.id) ?? randomId();
                      retries.current.set(job.id, requestId);
                      try {
                        await submitFileOperation(job.retry!, requestId);
                      } catch (cause) {
                        setActionError(getErrorMessage(cause, t("common.requestFailed")));
                      } finally {
                        setBusy(null);
                      }
                    }}
                  >
                    {t("fileOperations.retryFailed")}
                  </ActionButton>
                ) : null}
                {job.cancelRequested && ACTIVE.includes(job.status) ? (
                  <p className="text-xs text-[var(--text-muted)]">{t("fileOperations.cancelNotice")}</p>
                ) : null}
                {job.errorMessage ? <p className="break-words text-xs text-[var(--danger)]">{onlyFailure(job) ?? job.errorMessage}</p> : null}
                {job.result?.items?.length && (job.result.items.length > 1 || !onlyFailure(job)) ? (
                  <Disclosure variant="inset" title={t("fileOperations.results")} className="mt-2">
                    <ul className="max-h-52 overflow-y-auto">
                      {job.result.items.map((item) => (
                        <li key={item.id} className="break-all py-1 text-xs">
                          {item.path ?? item.name ?? item.id} · {t(`fileOperations.item.${item.state}`)}
                          {item.error ? `: ${item.error}` : ""}
                        </li>
                      ))}
                    </ul>
                  </Disclosure>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Dialog>
    </>
  );
}
