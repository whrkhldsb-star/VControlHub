import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import type { Prisma } from "@prisma/client";

const address = /https?:\/\/\S+/gi;

/**
 * The audit list and export read a playbook failure's step error through this mask, on every read and for good: an
 * audit entry is evidence and keeps the text recorded at the time, and that text can hold a request address with a
 * token in it — a webhook's (workers before 2026-11-22 stored it), or one quoted by a step's own error. Only the
 * address goes, so the entry still says what failed.
 */
export function projectPlaybookAuditEntry<T extends { action: string; detail: Prisma.JsonValue }>(row: T): T {
  const detail = row.detail;
  if (!["playbook.run.completed", "playbook.run.failed"].includes(row.action)
    || !detail || typeof detail !== "object" || Array.isArray(detail)) return row;
  const projected = { ...detail };
  if (typeof detail.summary === "string") projected.summary = localizeStoredSentence(detail.summary);
  if (row.action === "playbook.run.failed" && typeof detail.failedError === "string") projected.failedError = localizeStoredSentence(detail.failedError).replace(address, "[URL]");
  return projected.failedError === detail.failedError && projected.summary === detail.summary ? row : { ...row, detail: projected };
}
