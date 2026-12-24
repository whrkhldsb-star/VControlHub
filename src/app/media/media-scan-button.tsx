"use client";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/http/api-client";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { useVisibilityInterval } from "@/lib/hooks/use-visibility-interval";
import { encodeExpectedTeam } from "@/lib/http/expected-team";
import { useSessionGate } from "@/lib/auth/session-context";
import { useI18n } from "@/lib/i18n/use-locale";
import { randomId } from "@/lib/ui/random-id";
import { ActionButton } from "@/components/action-button";
import { Spinner } from "@/components/ui-primitives";
import type { MediaScanStatus } from "@/lib/media/scan-job";

const JOB_URL = "/api/media?job=1";
const active = (job: MediaScanStatus | null) => job?.status === "PENDING" || job?.status === "RUNNING";

export function MediaScanButton() {
  const teamId = useSessionGate().currentTeamId ?? null;
  return <ScopedScanButton key={JSON.stringify(teamId)} teamId={teamId} />;
}

function ScopedScanButton({ teamId }: { teamId: string | null }) {
  const { t } = useI18n();
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  // undefined restores the latest scan once, a string follows that job, null stays idle.
  const [activeId, setActiveId] = useState<string | null | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const requestKey = useRef<string | null>(null);
  const submission = useRef<AbortController | null>(null);
  useEffect(() => () => submission.current?.abort(), []);

  const fetchJob = useCallback(async (signal: AbortSignal) => {
    const url = activeId ? `${JOB_URL}&id=${encodeURIComponent(activeId)}` : JOB_URL;
    const response = await api.get<{ job: MediaScanStatus | null }>(url, {
      signal, params: { scope: encodeExpectedTeam(teamId) },
    });
    return response.job;
  }, [activeId, teamId]);

  function apply(next: MediaScanStatus | null, followedId?: string | null) {
    setError(null);
    setActiveId(next && active(next) ? next.id : null);
    if (next?.status === "COMPLETED" && followedId === next.id) {
      startTransition(() => router.refresh());
    }
  }

  const { data: job, setData: setJob } = useResourcePolling({
    key: JSON.stringify([activeId, teamId]),
    fetcher: fetchJob,
    enabled: activeId !== null,
    intervalSeconds: activeId ? 1.5 : 0,
    maxBackoffSeconds: 30,
    pauseWhenHidden: false,
    onSuccess: (next) => apply(next, activeId),
    onError(err) {
      setError(err instanceof Error ? err.message : t("mediaScanButton.error"));
      if (!activeId || (err instanceof Error && "status" in err && [401, 403, 404, 409].includes(Number(err.status)))) {
        setActiveId(null);
        setJob(null);
      }
    },
  });
  useVisibilityInterval(() => setNow(Date.now()), activeId ? 1000 : null);

  async function handleScan() {
    if (submission.current) return;
    const controller = new AbortController();
    submission.current = controller;
    setActiveId(null); // Supersede any in-flight restoration of an earlier scan.
    setSubmitting(true);
    setError(null);
    try {
      requestKey.current ??= randomId();
      const { job } = await api.post<{ job: MediaScanStatus }>(
        `${JOB_URL}&requestKey=${requestKey.current}`, undefined,
        { expectedTeamId: teamId, signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      requestKey.current = null;
      setNow(Date.now());
      setJob(job);
      apply(job, job.id); // A replay can already be complete after a lost response.
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : t("mediaScanButton.error"));
    } finally {
      submission.current = null;
      if (!controller.signal.aborted) setSubmitting(false);
    }
  }

  const busy = submitting || !!activeId;
  const stage = submitting ? "queued" : job?.stage;
  const seconds = job ? Math.max(0, Math.round((now - Date.parse(job.startedAt)) / 1000)) : 0;
  const result = !busy && job?.status === "COMPLETED" ? job.result : null;
  const indexing = result?.indexing;
  const issue = error ?? (job?.status === "FAILED" ? job.error ?? t("mediaScanButton.error") : job?.status === "CANCELLED" ? t("fileOperations.status.CANCELLED") : null);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <ActionButton variant="outline" onClick={handleScan} disabled={busy || isPending}>
          {t(busy ? "mediaScanButton.scanning" : "mediaScanButton.idle")}
        </ActionButton>
        {busy && <p role="status" className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
          <Spinner size="sm" label={t("mediaScanButton.scanning")} />
          <span>{stage === "queued" ? t("fileOperations.status.PENDING")
            : t(stage === "indexing" ? "mediaScanButton.stage.indexing" : "mediaScanButton.stage.scanning", { seconds })}</span>
        </p>}
        {result && <p role="status" className="text-sm text-[var(--success)]">{t(result.removed ? "mediaScanButton.summaryRemoved" : "mediaScanButton.summary",
          { scanned: result.scanned, upserted: result.upserted, removed: result.removed })}</p>}
      </div>
      {result && <p className="text-xs text-[var(--text-muted)]">{t("mediaScanButton.details", {
        created: result.created, updated: result.updated, unchanged: result.unchanged, images: result.byType.image, videos: result.byType.video,
        audio: result.byType.audio, folders: indexing?.directories ?? 0, seconds: Math.max(1, Math.round(result.durationMs / 1000)),
      })}</p>}
      {indexing?.partial && <p role="note" className="text-sm text-[var(--warning)]">{[
        indexing.reasons.includes("depthLimit") && t("mediaScanButton.partialDepth", { directories: indexing.directories }),
        indexing.reasons.some(r => r === "timeLimit" || r === "directoryLimit") && t("mediaScanButton.partialLimit", { directories: indexing.directories }),
        indexing.errorCount > 0 && t("mediaScanButton.partialErrors", { directories: indexing.directories, errors: indexing.errorCount }),
      ].filter(Boolean).join(" ")}</p>}
      {issue && <p role="alert" className="text-sm text-[var(--danger)]">{issue}</p>}
    </div>
  );
}
