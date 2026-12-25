import { readFile } from "node:fs/promises";
import { APP_TIME_ZONE, zonedDateTimeToDate } from "../src/lib/datetime/time-zone";
import { test, expect, prisma } from "./helpers/local-journey";

test("audit list and downloaded CSV cover the same whole minutes of the chosen range", async ({ lab }) => {
  const teamId = await lab.team("audit"), actorId = await lab.actor(teamId, ["audit:read"]);
  const first = "2026-11-01T09:30", last = "2026-11-01T10:30";
  const start = zonedDateTimeToDate(first)!.getTime(), end = zonedDateTimeToDate(last)!.getTime() + 59_999;
  const bounds = { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
  // One entry just outside each bound and one exactly on it.
  const rows = [start - 1, start, end, end + 1].map((time, i) => ({ id: `${lab.key}-${i}`, action: `${lab.key}.${i}`, actorType: "USER" as const, actorId, teamId, detail: {}, createdAt: new Date(time) }));
  await prisma.auditLog.createMany({ data: rows });
  const ctx = await lab.context(actorId), page = await lab.page(ctx, `/audit?actorId=${actorId}`);
  await expect(page.locator("#audit-filter-zone")).toContainText(APP_TIME_ZONE);
  await page.getByLabel("From", { exact: true }).fill(first);
  const list = page.waitForResponse(r => { const u = new URL(r.url()); return u.pathname === "/api/audit" && u.searchParams.get("to") === bounds.to; });
  await page.getByLabel("To", { exact: true }).fill(last);
  const listed = await list;
  expect(new URL(listed.url()).searchParams.get("from")).toBe(bounds.from);
  expect((await listed.json()).logs.map((r: { id: string }) => r.id).sort()).toEqual([rows[1]!.id, rows[2]!.id]);
  const [download, response] = await Promise.all([
    page.waitForEvent("download"),
    page.waitForResponse(r => new URL(r.url()).pathname === "/api/audit/export"),
    (async () => { await page.getByRole("searchbox").fill(lab.key); await page.getByRole("button", { name: "Export CSV" }).click(); })(),
  ]);
  expect(Object.fromEntries(new URL(response.url()).searchParams)).toMatchObject({ ...bounds, search: lab.key, actorId });
  const text = await readFile((await download.path())!, "utf8");
  for (const [i, row] of rows.entries()) if (i === 1 || i === 2) expect(text).toContain(row.action); else expect(text).not.toContain(row.action);
});
