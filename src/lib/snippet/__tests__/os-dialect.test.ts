import { expect, it, vi } from "vitest";
import { listSnippets } from "../service";
import type { SnippetTargetOs } from "../schema";

const tx = vi.hoisted(() => ({ snippet: { findMany: vi.fn() }, $queryRaw: vi.fn() }));
vi.mock("@/lib/db", () => ({ prisma: { $transaction: (run: (client: typeof tx) => unknown) => run(tx) } }));
const viewer = { userId: "user", currentTeamId: null, platformAdmin: false };

it.each(["LINUX", "WINDOWS"] as SnippetTargetOs[])("protects %s and ANY slots from 501 newer incompatible rows", async targetOs => {
  const other = targetOs === "LINUX" ? "WINDOWS" : "LINUX";
  // Newest first; a single unranked LIMIT 500 would return only incompatible rows.
  const rows = [...Array.from({ length: 501 }, (_, i) => ({ id: `new-${i}`, osDialect: other })), { id: "portable", osDialect: "ANY" }, { id: "matching", osDialect: targetOs }];
  tx.snippet.findMany.mockImplementation(({ where, orderBy, take }) => {
    expect(orderBy).toEqual([{ updatedAt: "desc" }, { id: "asc" }]);
    const os = where.AND.find((clause: { osDialect?: string }) => clause.osDialect)?.osDialect;
    return rows.filter(row => !os || row.osDialect === os).slice(0, take);
  });
  tx.$queryRaw.mockResolvedValue(rows.map(row => ({ id: row.id, preview: "", length: 0 })));
  const compatible = await listSnippets({ viewer, targetOs });
  expect(compatible.map(row => row.id)).toEqual(["matching", "portable"]);
  const all = await listSnippets({ viewer, targetOs, showAllOs: true });
  expect(all).toHaveLength(500);
  expect(all.slice(0, 2).map(row => row.id)).toEqual(["matching", "portable"]);
  expect(all.slice(2).every(row => row.osDialect === other)).toBe(true);
});
