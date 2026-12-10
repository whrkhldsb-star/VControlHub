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

/** Collect the complete selector in bounded database pages. The query orders ties by id. */
export async function collectOptionPages<T extends { id: string }>(
  page: (options: { take: number; skip?: number; cursor?: { id: string } }) => Promise<T[]>,
) {
  const rows: T[] = [];
  const size = 200;
  for (;;) {
    const last = rows.at(-1);
    const batch = await page({ take: size, ...(last && { cursor: { id: last.id }, skip: 1 }) });
    rows.push(...batch);
    if (batch.length < size) return rows;
  }
}
