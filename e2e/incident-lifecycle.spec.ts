import { test, expect, prisma, responseFor } from "./helpers/local-journey";

test("incident UI: acknowledge, filter and confirm resolution only in its customer", async ({ lab }) => {
  const teamId = await lab.team("incident"), other = await lab.team("outside");
  const user = await lab.actor(teamId, ["notification:manage"]), ctx = await lab.context(user);
  // Both switched on: the evaluation, which runs every minute, closes an alert of a rule or a server that is off.
  const serverId = await lab.server(teamId, true);
  const rule = await prisma.alertRule.create({ data: { name: lab.key, teamId, metric: "cpu_usage", operator: "gt", threshold: 90, serverIds: [serverId], notifyChannels: [] } });
  lab.defer(() => prisma.alertRule.deleteMany({ where: { id: rule.id } }));
  const incident = await prisma.alertIncident.create({ data: { fingerprint: lab.key, ruleId: rule.id, serverId, serverName: serverId, title: lab.key, message: "Threshold exceeded", metric: rule.metric, operator: rule.operator, threshold: 90, value: 95 } });
  const page = await lab.page(ctx, `/alert-rules?incident=${incident.id}`);
  const row = page.locator("[data-list-row]").filter({ has: page.locator("[data-incident-focused]") });
  await row.getByRole("button", { name: "Acknowledge" }).click();
  await expect(row).toContainText("Acknowledged");
  const filter = async (context: typeof ctx, status: string) => {
    const reply = await context.request.get(`/api/alert-incidents?status=${status}`);
    expect(reply.status()).toBe(200);
    return ((await reply.json()).incidents as { id: string }[]).map(r => r.id);
  };
  expect(await filter(ctx, "ACKNOWLEDGED")).toContain(incident.id);
  expect(await filter(ctx, "OPEN")).not.toContain(incident.id);
  expect(await filter(await lab.context(await lab.actor(other, ["notification:manage"])), "ACKNOWLEDGED")).not.toContain(incident.id);
  await row.getByRole("button", { name: "Close manually" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await prisma.alertIncident.findUniqueOrThrow({ where: { id: incident.id } })).toMatchObject({ status: "ACKNOWLEDGED", acknowledgedById: user, resolvedAt: null });
  await row.getByRole("button", { name: "Close manually" }).click();
  const reply = responseFor(page, "/api/alert-incidents", "POST");
  await page.getByRole("button", { name: "Close manually", exact: true }).filter({ visible: true }).last().click();
  expect((await reply).status()).toBe(200);
  await page.reload();
  await expect(row).toContainText("Closed manually. Recovery unverified.");
  expect(await filter(ctx, "RESOLVED")).toContain(incident.id);
});

test("incident UI: its menu takes the server out of the rule, which goes on watching the others", async ({ lab }) => {
  const teamId = await lab.team("leave-out");
  const ctx = await lab.context(await lab.actor(teamId, ["notification:manage", "server:read"]));
  const [busy, calm] = [await lab.server(teamId, true), await lab.server(teamId, true)];
  const rule = await prisma.alertRule.create({ data: { name: lab.key, teamId, metric: "cpu_usage", operator: "gt", threshold: 90, notifyChannels: [] } });
  lab.defer(() => prisma.alertRule.deleteMany({ where: { id: rule.id } }));
  const open = (serverId: string) => prisma.alertIncident.create({ data: { fingerprint: `${rule.id}::${serverId}::cpu_usage`, ruleId: rule.id, serverId, serverName: serverId, title: lab.key, message: "Threshold exceeded", metric: rule.metric, operator: rule.operator, threshold: 90, value: 95 } });
  const [noise, kept] = [await open(busy), await open(calm)];
  const page = await lab.page(ctx, `/alert-rules?incident=${noise.id}`);
  const row = page.locator("[data-list-row]").filter({ has: page.locator("[data-incident-focused]") });
  await row.getByRole("button", { name: /^More actions for / }).click();
  await page.getByRole("menuitem", { name: `Stop watching ${busy} with this rule` }).click();
  const reply = responseFor(page, "/api/alert-rules", "PATCH");
  await page.getByRole("dialog").getByRole("button", { name: "Stop watching", exact: true }).click();
  expect((await reply).status()).toBe(200);
  await expect(page.getByText(/^\(all servers except /)).toBeVisible();
  expect(await prisma.alertRule.findUniqueOrThrow({ where: { id: rule.id } })).toMatchObject({ enabled: true, serverIds: [], excludedServerIds: [busy] });
  expect((await prisma.alertIncident.findUniqueOrThrow({ where: { id: noise.id } })).status).toBe("RESOLVED");
  expect((await prisma.alertIncident.findUniqueOrThrow({ where: { id: kept.id } })).status).toBe("OPEN");
});
