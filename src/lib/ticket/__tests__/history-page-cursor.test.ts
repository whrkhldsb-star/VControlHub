import { expect, it } from "vitest";
import { historyPage, historyQuery, requestHistoryCursor } from "@/lib/ticket/history-page";

it("continues across equal timestamps and IDs in both ticket history tables", () => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ createdAt: new Date(1), id: String(i).padStart(3, "0") }));
  const p = historyPage(rows, rows); expect(p.escalations).toHaveLength(200); expect(p.comments).toHaveLength(0);
  const cursor = requestHistoryCursor(new Request(`https://hub.test/?cursor=${p.nextCursor}`));
  expect(historyQuery("e", cursor).where?.OR[1]).toEqual({ createdAt: new Date(1), id: { lt: "001" } });
  expect(historyQuery("c", cursor).where?.OR[1]).toEqual({ createdAt: new Date(1) });
  const p2 = historyPage(rows, rows.slice(0, 1)); expect(p2.comments).toHaveLength(199); expect(p2.nextCursor).toBe("1:c:002");
});
