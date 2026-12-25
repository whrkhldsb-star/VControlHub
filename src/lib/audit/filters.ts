import { z } from "zod";

/**
 * The audit log's filters, as the list and the export read them from the query string: the same names, so an
 * export takes exactly what the page shows. `from`/`to` bound an incident's window (ISO times; the page sends
 * application wall time converted to UTC) and `actorId` keeps one account's actions.
 */
export const auditFilterQuerySchema = z.object({
  action: z.string().trim().min(1).optional(),
  severity: z.enum(["INFO", "WARNING", "CRITICAL", "ELEVATED"]).optional(),
  search: z.string().trim().min(1).optional(),
  actorId: z.string().trim().min(1).max(64).optional(),
  actorType: z.enum(["USER", "SYSTEM", "ASSISTANT"]).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

/** The severity filter for "warning and critical": the high-risk count counts a submitted command of these only. */
export const AUDIT_ELEVATED_SEVERITY = "ELEVATED";

/**
 * How far back a search reaches when no start is given. It reads every value of a record's details, which no
 * index serves, so the time index bounds it; the page says so under the search box.
 */
export const AUDIT_SEARCH_DEFAULT_DAYS = 30;

/** The most entries one export holds; the newest ones are kept. The page says so before and after an export. */
export const AUDIT_EXPORT_MAX_ROWS = 50_000;
