"use client";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { csrfFetch } from "@/lib/auth/csrf-client";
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
  const [job, setJob] = useState<MediaScanStatus | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const requestKey = useRef<string | null>(null);
  const followed = useRef<string | null>(null);
  const apply = useCallback((next: MediaScanStatus | null) => {
    setJob(next); setError(null);
    if (active(next)) followed.current = next!.id;
    else if (next?.status === "COMPLETED" && followed.current === next.id) {
      followed.current = null;
      startTransition(() => router.refresh());
    }
  }, [router]);

  // Restore the latest full scan for this account AND selected customer. A slow initial read
  // cannot replace a scan the user has since started. No browser storage holds another scope's result.
  useEffect(() => {
    const current = generation.current, controller = new AbortController();
    void csrfFetch<{ job: MediaScanStatus | null }>(JOB_URL, { signal: controller.signal, params: { scope: encodeExpectedTeam(teamId) } }).then(({ job }) => {
      if (!controller.signal.aborted && generation.current === current) apply(job);
    }).catch(err => {
      if (!controller.signal.aborted && generation.current === current) setError(err instanceof Error ? err.message : t("mediaScanButton.error"));
    });
    return () => controller.abort();
  }, [apply, teamId, t]);

  const activeId = active(job) ? job!.id : null;
  useEffect(() => {
    if (!activeId) return;
    const controller = new AbortController();
    let timer: number;
    async function poll() {
      try {
        const { job: next } = await csrfFetch<{ job: MediaScanStatus }>(`${JOB_URL}&id=${encodeURIComponent(activeId!)}`, { signal: controller.signal, params: { scope: encodeExpectedTeam(teamId) } });
        if (controller.signal.aborted) return;
        apply(next);
        if (!active(next)) return;
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : t("mediaScanButton.error"));
        if (err instanceof Error && "status" in err && [401, 403, 404, 409].includes(Number(err.status))) { setJob(null); return; }
      }
      timer = window.setTimeout(() => { void poll(); }, 1_500);
    }
    void poll();
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => { controller.abort(); window.clearTimeout(timer); window.clearInterval(clock); };
  }, [activeId, apply, t, teamId]);

  async function handleScan() {
    ++generation.current;
    setSubmitting(true); setError(null);
    try {
      requestKey.current ??= randomId();
      const { job } = await csrfFetch<{ job: MediaScanStatus }>(`${JOB_URL}&requestKey=${requestKey.current}`, { method: "POST", expectedTeamId: teamId });
      requestKey.current = null;
      followed.current = job.id; // A replay can already be complete after a lost response.
      setNow(Date.now()); apply(job);
    } catch (err) { setError(err instanceof Error ? err.message : t("mediaScanButton.error")); }
    finally { setSubmitting(false); }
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
