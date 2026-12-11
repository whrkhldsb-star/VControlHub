import { readFile } from "node:fs/promises";
import { test, expect, prisma } from "./helpers/local-journey";

test("@t4-local audit list and downloaded CSV span both fold instants and refuse the spring gap", async ({ lab }) => {
	const teamId = await lab.team("audit"), actorId = await lab.actor(teamId, ["audit:read"]);
	const rows = ["05:29:59.999", "05:30:00.000", "06:30:59.999", "06:31:00.000"].map((time, i) => ({ id: `${lab.key}-${i}`, action: `${lab.key}.${i}`, actorType: "USER" as const, actorId, teamId, detail: {}, createdAt: new Date(`2026-11-01T${time}Z`) }));
	await prisma.auditLog.createMany({ data: rows });
	const ctx = await lab.context(actorId), page = await lab.page(ctx, `/audit?actorId=${actorId}`);
	await expect(page.locator("#audit-filter-zone")).toContainText("America/New_York");
	const from = page.getByLabel("From", { exact: true }), to = page.getByLabel("To", { exact: true });
	const fold = "2026-11-01T01:30", bounds = { from: "2026-11-01T05:30:00.000Z", to: "2026-11-01T06:30:59.999Z" };
	await from.fill(fold);
	const list = page.waitForResponse(r => { const u = new URL(r.url()); return u.pathname === "/api/audit" && u.searchParams.get("to") === bounds.to; });
	await to.fill(fold);
	const listed = await list;
	expect(new URL(listed.url()).searchParams.get("from")).toBe(bounds.from);
	expect((await listed.json()).logs.map((r: { id: string }) => r.id).sort()).toEqual([rows[1]!.id, rows[2]!.id]);
	const csv = page.getByRole("button", { name: "Export CSV" });
	// Let the valid, debounced list request finish before observing the invalid input window.
	const settledFilter = page.waitForResponse(r => { const u = new URL(r.url()); return u.pathname === "/api/audit" && u.searchParams.get("search") === lab.key && u.searchParams.get("to") === bounds.to; });
	const [download, response] = await Promise.all([page.waitForEvent("download"), page.waitForResponse(r => new URL(r.url()).pathname === "/api/audit/export"), (async () => { await page.getByRole("searchbox").fill(lab.key); await csv.click(); })()]);
	expect(Object.fromEntries(new URL(response.url()).searchParams)).toMatchObject({ ...bounds, search: lab.key, actorId });
	const text = await readFile((await download.path())!, "utf8");
	for (const [i, row] of rows.entries()) if (i === 1 || i === 2) expect(text).toContain(row.action); else expect(text).not.toContain(row.action);
	await settledFilter;
	const requests: string[] = []; let downloads = 0;
	page.on("request", r => { if (["/api/audit", "/api/audit/export"].includes(new URL(r.url()).pathname)) requests.push(r.url()); });
	page.on("download", () => downloads++);
	await from.fill("2026-03-08T02:30");
	await expect(page.locator("#audit-filter-from-error")).toContainText("does not exist");
	await expect(csv).toBeDisabled();
	await page.getByRole("searchbox").fill("spring-gap");
	await page.getByRole("searchbox").press("Enter");
	// Observe a full search debounce window after trying Enter on the invalid range.
	await page.waitForTimeout(500);
	expect(requests).toEqual([]); expect(downloads).toBe(0);
});
