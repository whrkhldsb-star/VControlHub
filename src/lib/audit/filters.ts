import { z } from "zod";

/**
 * The audit log's filters, as the list and the export read them from the query string: the same names, so an
 * export takes exactly what the page shows. `from`/`to` bound an incident's window (ISO times; the page sends
 * the viewer's local time converted to UTC) and `actorId` keeps one account's actions.
 */
export const auditFilterQuerySchema = z.object({
	action: z.string().trim().min(1).optional(),
	severity: z.enum(["INFO", "WARNING", "CRITICAL"]).optional(),
	search: z.string().trim().min(1).optional(),
	actorId: z.string().trim().min(1).max(64).optional(),
	from: z.coerce.date().optional(),
	to: z.coerce.date().optional(),
});

export type AuditFilterQuery = z.infer<typeof auditFilterQuerySchema>;

/** The most entries one export holds; the newest ones are kept. The page says so before and after an export. */
export const AUDIT_EXPORT_MAX_ROWS = 50_000;
