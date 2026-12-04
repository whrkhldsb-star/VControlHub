import { z } from "zod";
import { parseSearchParams } from "@/lib/http/parse-search-params";

export const HISTORY_LIMIT = 200;
type Kind = "c" | "e";
type Row = { createdAt: Date; id: string };
export type HistoryCursor = Row & { kind: Kind };

export function requestHistoryCursor(request: Request, commentsOnly = false): HistoryCursor | undefined {
  const { cursor } = parseSearchParams(request, z.object({ cursor: z.string().max(256)
    .regex(commentsOnly ? /^\d{1,13}:c:[\w-]+$/ : /^\d{1,13}:[ce]:[\w-]+$/).optional() }));
  if (!cursor) return;
  const [ms, kind, id] = cursor.split(":");
  return { createdAt: new Date(Number(ms)), kind: kind as Kind, id: id! };
}

export function historyQuery(kind: Kind, cursor?: HistoryCursor) {
  // Descending (createdAt, kind, id) gives both history tables one stable keyset.
  const where = cursor && { OR: [{ createdAt: { lt: cursor.createdAt } },
    ...(kind > cursor.kind ? [] : [{ createdAt: cursor.createdAt, ...(kind === cursor.kind && { id: { lt: cursor.id } }) }])] };
  return { ...(where && { where }), orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }], take: HISTORY_LIMIT + 1 };
}

export function historyPage<C extends Row, E extends Row>(comments: C[], escalations: E[]) {
  const ordered = [...comments.map(row => ({ kind: "c" as const, row })), ...escalations.map(row => ({ kind: "e" as const, row }))]
    .sort((a, b) => +b.row.createdAt - +a.row.createdAt || (a.kind !== b.kind ? (a.kind < b.kind ? 1 : -1) : a.row.id === b.row.id ? 0 : a.row.id < b.row.id ? 1 : -1));
  const page = ordered.slice(0, HISTORY_LIMIT);
  const last = page.at(-1);
  const nextCursor = ordered.length > HISTORY_LIMIT && last ? `${+last.row.createdAt}:${last.kind}:${last.row.id}` : null;
  return { comments: page.flatMap(item => item.kind === "c" ? [item.row] : []), escalations: page.flatMap(item => item.kind === "e" ? [item.row] : []), nextCursor };
}
