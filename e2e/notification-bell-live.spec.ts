import type { Page } from "@playwright/test";
import { test, expect, prisma, csrf, responseFor } from "./helpers/local-journey";

function messages(page: Page) {
  const frames: { type: string; id?: string; count?: number }[] = [];
  page.on("websocket", ws => {
    if (new URL(ws.url()).pathname !== "/ws") return;
    ws.on("framereceived", ({ payload }) => { const m = JSON.parse(payload.toString()); frames.push({ type: m.type, id: m.data?.id, count: m.count }); });
  });
  return frames;
}

test("real budget notification and unread counts reach both tabs over /ws", async ({ lab }) => {
  const teamId = await lab.team("bell"), userId = await lab.actor(teamId, ["cost:read", "cost:manage"]);
  const ctx = await lab.context(userId), control = await lab.context(await lab.actor(await lab.team("other"), "viewer"));
  const pages = await Promise.all([ctx.newPage(), ctx.newPage(), control.newPage()]);
  const frames = pages.map(messages);
  await Promise.all(pages.map(p => p.goto("/notifications")));
  for (const events of frames) await expect.poll(() => events).toEqual(expect.arrayContaining([expect.objectContaining({ type: "connected" }), expect.objectContaining({ type: "unread_count", count: 0 })]));
  const budget = await prisma.costBudget.create({ data: { name: lab.key, teamId, category: "vps", limitAmount: 100 } });
  lab.defer(async () => {
    await prisma.notification.deleteMany({ where: { teamId, actionUrl: { startsWith: `/cost-summary?budget=${budget.id}&` } } });
    await prisma.costBudgetAlertDelivery.deleteMany({ where: { budgetId: budget.id } });
    await prisma.costBudget.deleteMany({ where: { id: budget.id } });
  });
  const cost = await prisma.costEntry.create({ data: { teamId, category: "vps", amount: 95, currency: "CNY", provider: lab.key, effectiveDate: new Date() } });
  lab.defer(() => prisma.costEntry.deleteMany({ where: { id: cost.id } }));
  const check = () => ctx.request.post("/api/cost/budgets/check", { headers });
  const headers = await csrf(ctx);
  expect((await check()).status()).toBe(200);
  const { id } = await prisma.notification.findFirstOrThrow({ where: { teamId, userId, actionUrl: { startsWith: `/cost-summary?budget=${budget.id}&` } } });
  const bell = (page: Page) => page.locator('button[aria-controls="notification-popover"]:visible');
  for (const i of [0,1]) {
    await expect.poll(() => frames[i]).toEqual(expect.arrayContaining([expect.objectContaining({ type: "notification", id }), expect.objectContaining({ type: "unread_count", count: 1 })]));
    await expect(bell(pages[i]!)).toHaveText("1");
  }
  expect(frames[2]!.some(f => f.id === id)).toBe(false);
  expect((await (await check()).json()).result.notificationsSent).toBe(0);
  const page = pages[0]!;
  await bell(page).click();
  const dialog = page.locator("#notification-popover");
  await expect(dialog).toContainText(lab.key);
  const marked = responseFor(page, "/api/notifications", "PATCH");
  const offsets = frames.map(f => f.length);
  await dialog.getByRole("button", { name: /Mark all.*read/i }).click();
  expect((await marked).status()).toBe(200);
  for (const i of [0,1]) {
    await expect.poll(() => frames[i]!.slice(offsets[i])).toContainEqual(expect.objectContaining({ type: "unread_count", count: 0 }));
    await expect(bell(pages[i]!)).toHaveText("");
    expect(frames[i]!.filter(f => f.id === id)).toHaveLength(1);
  }
  await page.reload();
  expect(await (await ctx.request.get("/api/notifications?countOnly=1")).json()).toEqual({ unreadCount: 0 });
});
