import type { Locale } from "@/lib/i18n/service-translations";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";
import { withoutDownloadUrls } from "@/lib/text/download-source";

/** Older workers and daemons sometimes included signed source URLs in their diagnostics. */
export function publicDownloadText(value: string | null | undefined, locale: Locale, source?: string) {
  const text = localizeStoredText(value, locale);
  return text && withoutDownloadUrls(text, source);
}

/** Only download business fields belong in task responses. */
export function publicDownloadFields<T extends {
  jobId: string | null; transferManifest: unknown; agentRootIdentity?: string | null; batchUrls?: string | null;
}>(task: T) {
  const { jobId: _job, transferManifest: _manifest, agentRootIdentity: _root, batchUrls: _batch, ...fields } = task;
  return fields;
}

/** DownloadTask counters are decimal text, including when the total exceeds the safe integer range. */
export function completedDownloadBytes(files: ReadonlyArray<{ size: number | bigint }>) {
  const total = files.reduce((sum, file) => sum + BigInt(file.size), BigInt(0)).toString();
  return { completedBytes: total, totalBytes: total, fileSize: total };
}

/** Keep aria2's decimal strings exact instead of rounding them through Number on every poll. */
export function storedByteCount(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value === "bigint") return value >= BigInt(0) ? value.toString() : null;
  if (typeof value === "string" && /^\d+$/.test(value)) return value.replace(/^0+(?=\d)/, "");
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? String(Math.trunc(numeric)) : null;
}
