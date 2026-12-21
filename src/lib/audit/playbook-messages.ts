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
  if (row.action !== "playbook.run.failed" || !detail || typeof detail !== "object" || Array.isArray(detail)
    || typeof detail.failedError !== "string") return row;
  const failedError = detail.failedError.replace(address, "[URL]");
  return failedError === detail.failedError ? row : { ...row, detail: { ...detail, failedError } };
}
