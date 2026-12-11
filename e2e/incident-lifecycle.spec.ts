import { test, expect, prisma, responseFor } from "./helpers/local-journey";

test("@t4-local incident UI: acknowledge, filter and confirm resolution only in its customer", async ({ lab }) => {
	const teamId = await lab.team("incident"), other = await lab.team("outside");
	const user = await lab.actor(teamId, ["notification:manage"]), ctx = await lab.context(user);
	const serverId = await lab.server(teamId);
	const rule = await prisma.alertRule.create({ data: { name: lab.key, teamId, metric: "cpu_usage", operator: "gt", threshold: 90, enabled: false, serverIds: [serverId], notifyChannels: [] } });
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
	await row.getByRole("button", { name: "Mark resolved" }).click();
	await page.getByRole("button", { name: "Cancel", exact: true }).click();
	expect(await prisma.alertIncident.findUniqueOrThrow({ where: { id: incident.id } })).toMatchObject({ status: "ACKNOWLEDGED", acknowledgedById: user, resolvedAt: null });
	await row.getByRole("button", { name: "Mark resolved" }).click();
	const reply = responseFor(page, "/api/alert-incidents", "POST");
	await page.getByRole("button", { name: "Mark resolved", exact: true }).filter({ visible: true }).last().click();
	expect((await reply).status()).toBe(200);
	await page.reload();
	await expect(page.getByTestId("incident-focus-notice")).toContainText(/resolved/i);
	expect(await filter(ctx, "RESOLVED")).toContain(incident.id);
});
