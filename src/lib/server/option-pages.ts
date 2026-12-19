import { collectOptionPages } from "@/lib/db/collect-option-pages";

/** A server as a picker shows it: name, address, customer and approval-policy tags. */
export type ServerPickerOption = { id: string; name: string; host: string; teamName: string | null; policyTags: string[] };

/**
 * Every server of every customer, for the approval-policy preview of the settings page. Platform administrators
 * only: the caller checks (the preview asked for raw server ids, which nobody has at hand).
 */
export async function listAllServerPickerOptions(): Promise<ServerPickerOption[]> {
  const { prisma } = await import("@/lib/db");
  const rows = await collectOptionPages(page => prisma.server.findMany({
    orderBy: [{ name: "asc" }, { id: "asc" }],
    ...page,
    select: { id: true, name: true, host: true, policyTags: true, team: { select: { name: true } } },
  }));
  return rows.map((row) => ({ id: row.id, name: row.name, host: row.host, teamName: row.team?.name ?? null, policyTags: row.policyTags ?? [] }));
}
