"use client";
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
import { Spinner } from "@/components/ui-primitives";

type Indexing = { directories: number; nodes: number; partial: boolean; errorCount: number; reasons?: string[] };
type ScanResult = {
  scanned: number;
  upserted: number;
  removed?: number;
  created?: number;
  updated?: number;
  unchanged?: number;
  byType?: { image: number; video: number; audio: number };
  durationMs?: number;
  /** The folder indexing done before the scan; partial when a limit was reached or a folder could not be listed. */
  indexing?: Indexing;
};

/** The two stages, each its own request, so the button can say which one is under way (S3-6). */
export type MediaScanStage = "indexing" | "scanning";

export function MediaScanButton() {
  const { t } = useI18n();
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [stage, setStage] = useState<MediaScanStage | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [partialNotice, setPartialNotice] = useState<string | null>(null);
  const disabled = stage !== null || isPending;

  // A scan of a large library takes a while: say how long it has been running, once a second.
  useEffect(() => {
    if (stage === null) return;
    const timer = window.setInterval(() => setElapsed(Math.round((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [stage, startedAt]);

  async function handleScan() {
    const started = Date.now();
    setStartedAt(started);
    setElapsed(0);
    setStage("indexing");
    setMessage(null);
    setDetails(null);
    setError(null);
    setPartialNotice(null);
    try {
      // Stage 1: index the storage folders, subfolders included, so the scan finds what nobody has opened.
      const indexed = await csrfFetch<{ indexing?: Indexing }>("/api/media?scan=0", { method: "POST" });
      // Stage 2: turn what the index holds into media entries.
      setStage("scanning");
      const result = await csrfFetch<ScanResult>("/api/media?index=0", { method: "POST" });
      const indexing = indexed?.indexing ?? result.indexing;
      // One sentence each: the removed count used to be a piece glued onto the end.
      setMessage(
        result.removed
          ? t("mediaScanButton.summaryRemoved", { scanned: result.scanned, upserted: result.upserted, removed: result.removed })
          : t("mediaScanButton.summary", { scanned: result.scanned, upserted: result.upserted }),
      );
      const seconds = Math.max(1, Math.round((Date.now() - started) / 1000));
      setDetails(t("mediaScanButton.details", {
        created: result.created ?? 0,
        updated: result.updated ?? 0,
        unchanged: result.unchanged ?? 0,
        images: result.byType?.image ?? 0,
        videos: result.byType?.video ?? 0,
        audio: result.byType?.audio ?? 0,
        folders: indexing?.directories ?? 0,
        seconds,
      }));
      // The scan only finds what is indexed. When the indexing before it stopped early, say so: the list
      // below is then not the whole library. Another root scan starts from the same place.
      if (indexing?.partial) {
        const bounded = !indexing.errorCount || indexing.reasons?.some(reason => reason !== "errors");
        setPartialNotice([
          bounded && t(indexing.reasons?.includes("depthLimit") ? "mediaScanButton.partialDepth" : "mediaScanButton.partialLimit", { directories: indexing.directories }),
          indexing.errorCount > 0 && t("mediaScanButton.partialErrors", { directories: indexing.directories, errors: indexing.errorCount }),
        ].filter(Boolean).join(" "));
      }
      startTransition(() => router.refresh());
    } catch (scanError) {
      setError(
        scanError instanceof Error
          ? scanError.message
          : t("mediaScanButton.error"),
      );
    } finally {
      setStage(null);
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <ActionButton variant="outline"
          onClick={handleScan}
          disabled={disabled}>
          {stage !== null
            ? t("mediaScanButton.scanning")
            : t("mediaScanButton.idle")}
        </ActionButton>
        {stage !== null ? (
          <p role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
            <Spinner size="sm" label={t("mediaScanButton.scanning")} />
            <span>{t(stage === "indexing" ? "mediaScanButton.stage.indexing" : "mediaScanButton.stage.scanning", { seconds: elapsed })}</span>
          </p>
        ) : null}
        {message && stage === null && (
          <p role="status" className="text-sm text-[var(--success)]">
            {message}
          </p>
        )}
      </div>
      {details && stage === null && (
        <p className="text-xs text-[var(--text-muted)]">{details}</p>
      )}
      {partialNotice && (
        <p role="note" className="text-sm text-[var(--warning)]">
          {partialNotice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-[var(--danger)]">
          {error}
        </p>
      )}
    </div>
  );
}
