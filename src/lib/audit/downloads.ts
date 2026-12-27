import { Prisma } from "@prisma/client";
import { downloadSourceLabel, downloadUrlPattern, withoutDownloadUrls } from "@/lib/text/download-source";
import { isRecord } from "@/lib/type-guards";

/** A retained entry can outlive the download, its credentials and the worker which wrote it. */
export function projectDownloadAuditEntry<T extends { action: string; detail: Prisma.JsonValue }>(row: T): T {
  if (!row.action.startsWith("download.") || !isRecord(row.detail)) return row;
  const detail = { ...row.detail };
  for (const [key, value] of Object.entries(detail)) {
    if (key === "url") detail[key] = typeof value === "string" ? downloadSourceLabel(value) : null;
    else if (typeof value === "string") detail[key] = withoutDownloadUrls(value);
  }
  return { ...row, detail };
}

// Searching or counting matching entries must not disclose a hidden path, token, tracker or userinfo.
// Only capture the scheme, hostname and optional port. Leave an unrecognised address out of search.
const origin = String.raw`^(https?://)(?:[^/?#\\\s]*@)?([a-z0-9._-]+|\[[0-9a-f:]+\])(:[0-9]+)?(?:[/?#]|$)`;
export const searchableAuditValue = Prisma.sql`(CASE
  WHEN NOT starts_with(l.action, 'download.') THEN field.value
  WHEN field.key <> 'url' THEN regexp_replace(field.value, ${downloadUrlPattern.source}, '[URL]', 'gi')
  WHEN field.value ILIKE 'magnet:%' THEN 'magnet:'
  ELSE array_to_string(regexp_match(field.value, ${origin}, 'i'), '')
END)`;
