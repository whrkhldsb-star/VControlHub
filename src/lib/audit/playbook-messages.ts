import type { Prisma } from "@prisma/client";

const failureText = "Webhook delivery failed";
const hasUrl = /https?:\/\//i;

/** Safe to apply before list or export serialization while older workers are still running. */
export function projectPlaybookAuditEntry<T extends { action: string; detail: Prisma.JsonValue }>(row: T): T {
  const detail = row.detail;
  if (row.action !== "playbook.run.failed" || !detail || typeof detail !== "object" || Array.isArray(detail)
    || typeof detail.failedError !== "string" || !hasUrl.test(detail.failedError)) return row;
  return { ...row, detail: { ...detail, failedError: failureText } };
}
