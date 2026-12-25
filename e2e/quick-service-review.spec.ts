import { test, expect, prisma, responseFor } from "./helpers/local-journey";

test("changed remote catalog definition requires a second review before enqueue", async ({ lab }) => {
  const teamId = await lab.team("catalog"), user = await lab.actor(teamId, "admin");
  const serverId = await lab.server(teamId, true), slug = lab.key;
  const src = await prisma.appSource.create({ data: { name: slug, displayName: slug, url: "https://example.invalid/fixture", lastSyncAt: new Date(), apps: { create: { name: slug, slug, image: "fixture/catalog:1", category: "other", defaultPort: 18081 } } } });
  lab.defer(() => prisma.appSource.deleteMany({ where: { id: src.id } }));
  const ctx = await lab.context(user);
  // Only Docker capability and port discovery are simulated. Catalog, revisions, writes and jobs are real.
  await ctx.route(url => url.pathname === "/api/quick-services/check-port", route => route.fulfill({ json: { available: true, usedBy: null } }));
  await ctx.route(url => url.pathname === "/api/quick-services", async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    const catalog = await response.json();
    await route.fulfill({ response, json: { ...catalog, docker: { ...catalog.docker, available: true }, usedPorts: [] } });
  });
  const page = await lab.page(ctx, `/quick-services?server=${serverId}`);
  await page.getByRole("combobox", { name: /Target server/i }).selectOption(serverId);
  await page.getByRole("tab", { name: /Community/i }).click();
  await page.locator("#quick-service-search").fill(slug);
  const card = page.locator("[data-card]").filter({ has: page.getByRole("heading", { name: slug, exact: true }) }).last();
  await card.getByRole("button", { name: /Install/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Next" }).click();
  const review = page.getByRole("dialog", { name: /Review install settings/i });
  await expect(review).toContainText("fixture/catalog:1");
  await prisma.appSourceApp.update({ where: { slug }, data: { image: "fixture/catalog:2" } });
  const submit = async () => {
    const reply = responseFor(page, "/api/quick-services", "POST");
    await review.getByRole("button", { name: "Install", exact: true }).click();
    return reply;
  };
  const stale = await submit();
  expect(stale.status()).toBe(409);
  expect(await stale.json()).toMatchObject({ reviewChanged: true });
  expect(await prisma.job.count({ where: { createdBy: user } })).toBe(0);
  expect(await prisma.auditLog.count({ where: { actorId: user, action: "quick_service.install" } })).toBe(0);
  await expect(review).toContainText("fixture/catalog:2");
  await expect(review).toContainText(serverId);
  const accepted = await submit();
  expect(accepted.status()).toBe(202);
  const result = await accepted.json();
  expect(result).toMatchObject({ queued: true, reused: false, taskId: `job:${result.jobId}` });
  expect(result).not.toHaveProperty("credentials");
  const revision = accepted.request().postDataJSON().revision;
  expect(revision).not.toBe(stale.request().postDataJSON().revision);
  expect(await prisma.job.findUniqueOrThrow({ where: { id: result.jobId } })).toMatchObject({ createdBy: user, teamId, payload: { serverId, instanceKey: serverId, endpointFingerprint: expect.any(String), slug, revision, customPort: 18081 } });
});
