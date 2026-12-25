import { test, expect, prisma, switchCustomer, responseFor } from "./helpers/local-journey";

test("stale budget save conflicts and the correct customer's draft restores", async ({ lab }) => {
  const a = await lab.team("a"), b = await lab.team("b");
  const ctx = await lab.context(await lab.actor(a, "admin"));
  for (const id of [a, b]) {
    await prisma.costBudget.create({ data: { id, teamId: id, name: id, category: "vps", limitAmount: 100 } });
    lab.defer(() => prisma.costBudget.deleteMany({ where: { id } }));
  }
  const page = await lab.page(ctx, `/cost-summary?budget=${a}`), chooser = await lab.page(ctx, "/customers");
  const edit = page.locator(`#budget-${a}`).getByRole("button", { name: "Edit" });
  await edit.click();
  const name = page.getByLabel("Budget name"), draft = `Edited ${lab.key}`;
  await name.fill(draft);
  await page.reload();
  await expect(name).toHaveValue(draft);
  const path = `/api/cost/budgets/${a}`;
  let release!: () => void, ready!: () => void;
  const held = new Promise<void>(resolve => { ready = resolve; }), resume = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**${path}`, async route => { ready(); await resume; await route.continue(); }, { times: 1 });
  const refused = responseFor(page, path, "PATCH");
  await page.getByRole("button", { name: "Save changes" }).click();
  try {
    await held;
    await switchCustomer(chooser, b);
    await expect(page.getByTestId("customer-scope-stale")).toContainText(b);
  } finally { release(); }
  const response = await refused;
  expect(response.request().headers()["x-vch-expected-team"]).toBe(`team:${a}`);
  expect(response.status()).toBe(409);
  for (const id of [a,b]) expect((await prisma.costBudget.findUniqueOrThrow({ where: { id } })).name).toBe(id);
  const reload = page.getByTestId("customer-scope-stale").getByRole("button", { name: "Reload page" });
  await reload.click();
  await expect(name).toBeHidden();
  await expect(page.locator(`#budget-${b}`)).toBeVisible();
  await switchCustomer(chooser, a);
  await reload.click();
  await expect(name).toHaveValue(draft);
  await prisma.costBudget.update({ where: { id: a }, data: { alertThresholdPercent: 73 } });
  const saved = responseFor(page, path, "PATCH");
  await page.getByRole("button", { name: "Save changes" }).click();
  const ok = await saved;
  expect(ok.status()).toBe(200);
  expect(ok.request().postDataJSON()).toEqual({ name: draft });
  // The form closes and the list follows by itself; a reload in the middle of that would be cut off.
  await expect(page.locator(`#budget-${a}`)).toContainText(draft);
  await page.reload();
  await expect(name).toBeHidden();
  await expect(page.locator(`#budget-${a}`)).toContainText(draft);
  expect(await prisma.costBudget.findUniqueOrThrow({ where: { id: a } })).toMatchObject({ name: draft, alertThresholdPercent: 73 });
});
