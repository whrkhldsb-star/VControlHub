"use client";

import { useRef, useState } from "react";

import { DrillChecks, readDrillChecks } from "@/components/backup/drill-checks";
import { api } from "@/lib/http/api-client";
import { localizeJobEventMessage } from "@/lib/i18n/structured-message";
import { useI18n } from "@/lib/i18n/use-locale";
import { formatDateTime } from "@/lib/datetime/format";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { useAsyncAction } from "@/lib/hooks/use-async-action";
import { ActionButton } from "@/components/action-button";
import { InlineLoading, Notice } from "@/components/ui-primitives";
import { RefreshCw } from "@/components/icons";
import { Dialog } from "@/components/ui/dialog";
import { StatusBadge } from "@/components/status-badge";
import type { RemediationEvidence } from "@/lib/operation-task/dto";
import { RemediationTimeline } from "./remediation-evidence";
import type { Tone } from "@/lib/ui/classes";

type JobEventLevel = "info" | "warn" | "error";

type JobEventRow = {
  id: string;
  jobId: string;
  type: string;
  level: string;
  message: string;
  workerId: string | null;
  payload: unknown;
  createdAt: string;
};

type JobEventsDialogProps = {
  jobId: string | null;
  open: boolean;
  onClose: () => void;
};

function buildLevelLabels(t: (key: string, vars?: Record<string, string | number>) => string): Record<JobEventLevel, string> {
  return {
    info: t("jobEventsDialog.level.info"),
    warn: t("jobEventsDialog.level.warn"),
    error: t("jobEventsDialog.level.error"),
  };
}

function buildTypeLabels(t: (key: string, vars?: Record<string, string | number>) => string): Record<string, string> {
  return {
    claimed: t("jobEventsDialog.type.claimed"),
    heartbeat: t("jobEventsDialog.type.heartbeat"),
    progress: t("jobEventsDialog.type.progress"),
    completed: t("jobEventsDialog.type.completed"),
    failed: t("jobEventsDialog.type.failed"),
    retrying: t("jobEventsDialog.type.retrying"),
    recovered: t("jobEventsDialog.type.recovered"),
    cancelled: t("jobEventsDialog.type.cancelled"),
    enqueued: t("jobEventsDialog.type.enqueued"),
  };
}

function levelTone(level: string): JobEventLevel {
  if (level === "error") return "error";
  if (level === "warn") return "warn";
  return "info";
}

/**
 * `data-tone` only carries a background for the seven hue names in globals.css,
 * so `data-tone="warn"` styled nothing — every level badge looked the same.
 */
const LEVEL_BADGE_TONE: Record<JobEventLevel, Tone> = {
  info: "info",
  warn: "warning",
  error: "danger",
};

const PAGE_SIZE = 100;

type EventsPage = { jobId: string; rows: JobEventRow[]; more: boolean; remediation?: RemediationEvidence };

async function readEvents(jobId: string, beforeId: string | null, signal?: AbortSignal): Promise<EventsPage> {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (beforeId) params.set("beforeId", beforeId);
  const { events = [], remediation } = await api.get<{ events?: JobEventRow[]; remediation?: RemediationEvidence }>(
    `/api/jobs/${encodeURIComponent(jobId)}/events?${params}`, { signal },
  );
  return { jobId, rows: events, remediation, more: events.length >= PAGE_SIZE };
}

function summarizePayload(payload: unknown): string | null {
  if (payload === null || payload === undefined) return null;
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload);
  } catch {
    return String(payload);
  }
}

export function JobEventsDialog({ jobId, open, onClose }: JobEventsDialogProps) {
  const { t, locale } = useI18n();
  const levelLabels = buildLevelLabels(t);
  const typeLabels = buildTypeLabels(t);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const key = open && jobId ? jobId : null;
  // The newest page belongs to the task the dialog shows; older pages are added below it on request, and a refresh
  // starts from the newest again.
  const [older, setOlder] = useState<EventsPage | null>(null);
  const more = useAsyncAction();
  const newest = useApiResource({
    key,
    fetcher: (signal) => readEvents(key!, null, signal),
    errorFallback: t("jobEventsDialog.loadError"),
    onSuccess: () => {
      setOlder(null);
      more.clearError();
    },
  });
  const pages = [newest.data, older?.jobId === key ? older : null].filter((page): page is EventsPage => page !== null);
  const events = Array.from(new Map(pages.flatMap((page) => page.rows).map((event) => [event.id, event])).values());
  const hasMore = pages.at(-1)?.more ?? false;
  const loading = newest.loading || more.busyKey !== null;
  const error = newest.error ?? more.error;
  const loadOlder = () => void more.run("older", async () => {
    const page = await readEvents(key!, events.at(-1)?.id ?? null);
    setOlder((current) => (current?.jobId === page.jobId ? { ...page, rows: [...current.rows, ...page.rows] } : page));
  }, { fallback: t("jobEventsDialog.loadError") });

  if (!open || !jobId) return null;

  return (
    <Dialog
      size="2xl"
      open={open}
      onClose={onClose}
      title={t("jobEventsDialog.title")}
      description={<span className="break-words">{t("jobEventsDialog.subtitle", { id: jobId })}</span>}
      closeLabel={t("jobEventsDialog.closeAria")}
      closeButtonRef={closeButtonRef}
      initialFocusRef={closeButtonRef}
      footer={<>
        <span className="text-xs text-[var(--text-muted)] sm:mr-auto sm:self-center">
          {t(hasMore ? "jobEventsDialog.totalCountMore" : "jobEventsDialog.totalCount", { count: events.length })}
        </span>
        <ActionButton variant="secondary" icon={<RefreshCw aria-hidden />} onClick={() => void newest.reload()} disabled={loading}>
          {t("jobEventsDialog.refresh")}
        </ActionButton>
        {hasMore ? (
          <ActionButton variant="secondary" onClick={loadOlder} disabled={loading}>
            {t("jobEventsDialog.loadMore")}
          </ActionButton>
        ) : null}
      </>}
    >
        <div aria-busy={loading}>
          {newest.data?.remediation && <RemediationTimeline evidence={newest.data.remediation} />}
          {error ? <Notice tone="danger" compact>{error}</Notice> : null}
          {loading && events.length === 0 ? (
            <InlineLoading label={t("jobEventsDialog.loading")} />
          ) : null}
          {!loading && !error && events.length === 0 ? (
            <p className="text-sm text-[var(--text-muted)]">{t("jobEventsDialog.empty")}</p>
          ) : null}
          {events.length > 0 ? (
            <ol className="divide-y divide-[var(--border-subtle)]">
              {events.map((event) => {
                const tone = levelTone(event.level);
                const typeLabel = typeLabels[event.type] ?? event.type;
                const checks = readDrillChecks(event.payload);
                const summary = checks ? null : summarizePayload(event.payload);
                return (
                  <li
                    key={event.id}
                    className="min-w-0 py-3 text-xs text-[var(--text-primary)]"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-[var(--text-primary)]">{typeLabel}</span>
                      <StatusBadge tone={LEVEL_BADGE_TONE[tone]}>{levelLabels[tone]}</StatusBadge>
                      <span className="text-[var(--text-muted)]">{formatDateTime(event.createdAt, locale, event.createdAt)}</span>
                      {event.workerId ? (
                        <span className="break-all font-mono text-xs text-[var(--text-muted)]" title={t("jobEventsDialog.workerIdTitle")}>
                          {event.workerId}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-1 break-words text-[var(--text-secondary)]">{localizeJobEventMessage(event, locale)}</p>
                    {checks && (
                      <div className="mt-2 space-y-2">
                        <DrillChecks checks={checks} t={t} />
                      </div>
                    )}
                    {summary ? (
                      <pre tabIndex={0} aria-label={typeLabel} data-inset className="mt-2 max-h-32 overflow-auto px-3 py-2 font-mono text-xs text-[var(--text-secondary)]">
                        {summary}
                      </pre>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          ) : null}
        </div>
    </Dialog>
  );
}
