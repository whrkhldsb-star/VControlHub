"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { csrfFetch } from "@/lib/auth/csrf-client";
import { useI18n } from "@/lib/i18n/use-locale";
import { ActionButton } from "@/components/action-button";
type ScanResult = {
  scanned: number;
  upserted: number;
  removed?: number;
  /** The folder indexing done before the scan; partial when a limit was reached or a folder could not be listed. */
  indexing?: { directories: number; nodes: number; partial: boolean; errorCount: number; reasons?: string[] };
};
export function MediaScanButton() {
  const { t } = useI18n();
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [isScanning, setIsScanning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [partialNotice, setPartialNotice] = useState<string | null>(null);
  const disabled = isScanning || isPending;
  async function handleScan() {
    setIsScanning(true);
    setMessage(null);
    setError(null);
    setPartialNotice(null);
    try {
      const result = await csrfFetch<ScanResult>("/api/media", {
        method: "POST",
      });
      // One sentence each: the removed count used to be a piece glued onto the end.
      setMessage(
        result.removed
          ? t("mediaScanButton.summaryRemoved", { scanned: result.scanned, upserted: result.upserted, removed: result.removed })
          : t("mediaScanButton.summary", { scanned: result.scanned, upserted: result.upserted }),
      );
      // The scan only finds what is indexed. When the indexing before it stopped early, say so: the list
      // below is then not the whole library, and scanning again continues from where the index is now.
      if (result.indexing?.partial) {
        setPartialNotice(
          result.indexing.errorCount > 0
            ? t("mediaScanButton.partialErrors", { directories: result.indexing.directories, errors: result.indexing.errorCount })
            : t("mediaScanButton.partialLimit", { directories: result.indexing.directories }),
        );
      }
      startTransition(() => router.refresh());
    } catch (scanError) {
      setError(
        scanError instanceof Error
          ? scanError.message
          : t("mediaScanButton.error"),
      );
    } finally {
      setIsScanning(false);
    }
  }
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <ActionButton variant="outline"
        onClick={handleScan}
        disabled={disabled}>
        {isScanning
          ? t("mediaScanButton.scanning")
          : t("mediaScanButton.idle")}
      </ActionButton>
      {message && (
        <p role="status" className="text-sm text-[var(--success)]">
          {message}
        </p>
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
