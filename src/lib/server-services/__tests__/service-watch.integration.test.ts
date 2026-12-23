// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { configurationDigest, verifiedRuleChannels } from "@/lib/alert/channel-grants";
import { ensureServiceDownRule } from "@/lib/alert/service-down-rule";
import { prisma } from "@/lib/db";
import { ALERT_RULE_SELECT } from "@/lib/health/alert-rule-evaluation";
import { evaluateServiceWatchAlerts } from "@/lib/health/service-watch-alerts";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { fileServiceAction, listServiceWatches, markServiceWatch } from "@/lib/server-services";
import { recordServiceReadings } from "../watch-store";

/** Marks, the check's readings, the rule a first mark creates and the alert it raises, on PostgreSQL. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("tell me when a service stops", () => {
	const id = randomUUID();
	const [own, other, quiet] = [`${id}-own`, `${id}-other`, `${id}-quiet`];
	const [web, db, foreign, lone] = [`${id}-web`, `${id}-db`, `${id}-foreign`, `${id}-lone`];
	const admin = { userId: id, username: id, displayName: id, roles: ["admin" as const], currentTeamId: null, mustChangePassword: false };
	const outsider = { userId: `${id}-out`, username: `${id}-out`, displayName: "out", roles: ["operator" as const], currentTeamId: other, mustChangePassword: false };
	// May file commands, may not write alert rules.
	const filer = { userId: `${id}-filer`, username: `${id}-filer`, displayName: "filer", roles: ["operator" as const], permissions: ["server:read", "command:create"] as never, currentTeamId: quiet, mustChangePassword: false };
	const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

	async function evaluate(ruleId: string) {
		const rule = await prisma.alertRule.findUniqueOrThrow({ where: { id: ruleId }, select: ALERT_RULE_SELECT });
		await evaluateServiceWatchAlerts([{ ...rule, version: configurationDigest(rule), notifyChannels: await verifiedRuleChannels(rule) }]);
		return prisma.alertIncident.findMany({ where: { ruleId, serverId: web } });
	}

	beforeAll(async () => {
		assertDisposableTestDatabase();
		for (const team of [own, other, quiet]) await prisma.team.create({ data: { id: team, name: team, slug: team } });
		for (const user of [admin, outsider, filer]) await prisma.user.create({ data: { id: user.userId, username: user.username, passwordHash: "fixture" } });
		const agent = { host: "fixture.invalid", username: "root", managementMode: "AGENT" as const, onboardingStatus: "READY" as const, agentLastSeenAt: new Date(), operatingSystem: "LINUX" as const };
		for (const [server, teamId] of [[web, own], [db, own], [foreign, other], [lone, quiet]] as const) await prisma.server.create({ data: { ...agent, id: server, name: server, teamId } });
		await prisma.alertRule.create({ data: { name: `${id} offline`, metric: "server_offline", operator: "eq", threshold: 1, notifyChannels: ["in_app"], teamId: own, cooldownMinutes: 15, escalationMinutes: 30 } });
	});
	afterAll(async () => {
		await prisma.alertRule.deleteMany({ where: { teamId: { in: [own, other, quiet] } } });
		await prisma.setting.deleteMany({ where: { key: { in: [own, other, quiet].map((team) => `alerts.serviceDownRuleCreated:${team}`) } } });
		await prisma.commandRequest.deleteMany({ where: { requesterId: { in: [admin.userId, outsider.userId, filer.userId] } } });
		await prisma.auditLog.deleteMany({ where: { actorId: { in: [admin.userId, outsider.userId, filer.userId] } } });
		await prisma.server.deleteMany({ where: { teamId: { in: [own, other, quiet] } } });
		await prisma.user.deleteMany({ where: { id: { in: [admin.userId, outsider.userId, filer.userId] } } });
		await prisma.team.deleteMany({ where: { id: { in: [own, other, quiet] } } });
	});

	it("creates the customer's rule once, with its offline rule's channels, when two people mark at the same moment", async () => {
		const answers = await Promise.all([web, db].map(async (server) => {
			const { server: owner } = await markServiceWatch(admin, server, "maibot.service");
			return ensureServiceDownRule(admin, owner);
		}));
		const rules = await prisma.alertRule.findMany({ where: { teamId: own, metric: "service_down" } });
		expect(rules).toHaveLength(1);
		expect(rules[0]).toMatchObject({ enabled: true, operator: "gte", threshold: 1, durationSeconds: 0, notifyChannels: ["in_app"] });
		expect(answers.filter((answer) => answer.created === "on")).toHaveLength(1);
		expect(answers.every((answer) => answer.rule?.id === rules[0]!.id && answer.rule.state === "on")).toBe(true);
	});

	it("creates it switched off for an account that may not write rules, and never again once deleted", async () => {
		const { server } = await markServiceWatch(filer, lone, "nginx.service");
		const first = await ensureServiceDownRule(filer, server);
		expect(first).toMatchObject({ created: "off", rule: { state: "off" } });
		await prisma.alertRule.deleteMany({ where: { teamId: quiet, metric: "service_down" } });
		await expect(ensureServiceDownRule(filer, server)).resolves.toEqual({ rule: null, created: null });
	});

	it("opens one incident after two bad checks, refreshes it when the set changes, and resolves it when all run", async () => {
		const rule = (await prisma.alertRule.findFirstOrThrow({ where: { teamId: own, metric: "service_down" } })).id;
		await markServiceWatch(admin, web, "napcat.service");
		await recordServiceReadings(web, [{ name: "maibot.service", state: "running", exitCode: null }, { name: "napcat.service", state: "running", exitCode: null }], minutesAgo(8), { checked: true });
		await recordServiceReadings(web, [{ name: "maibot.service", state: "failed", exitCode: 1 }, { name: "napcat.service", state: "running", exitCode: null }], minutesAgo(5), { checked: true });
		expect(await evaluate(rule)).toEqual([]);
		await recordServiceReadings(web, [{ name: "maibot.service", state: "failed", exitCode: 1 }, { name: "napcat.service", state: "running", exitCode: null }], minutesAgo(2), { checked: true });
		const opened = await evaluate(rule);
		expect(opened).toHaveLength(1);
		expect(opened[0]).toMatchObject({ status: "OPEN", value: 1, metric: "service_down", title: expect.stringContaining(web) });
		// Told where the rule tells: the in-app notice, the only channel the customer's offline rule has.
		expect(opened[0]!.pendingNotifyChannels.every((channel) => channel === "in_app")).toBe(true);
		expect(opened[0]!.message).toContain("maibot.service");
		expect(opened[0]!.message).not.toContain("napcat.service");

		await recordServiceReadings(web, [{ name: "maibot.service", state: "failed", exitCode: 1 }, { name: "napcat.service", state: "restarting", exitCode: null }], minutesAgo(1.8), { checked: true });
		await recordServiceReadings(web, [{ name: "maibot.service", state: "failed", exitCode: 1 }, { name: "napcat.service", state: "restarting", exitCode: null }], minutesAgo(0.9), { checked: true });
		const refreshed = await evaluate(rule);
		expect(refreshed).toHaveLength(1);
		expect(refreshed[0]).toMatchObject({ id: opened[0]!.id, status: "OPEN", value: 2 });
		expect(refreshed[0]!.message).toContain("napcat.service");

		await recordServiceReadings(web, [{ name: "maibot.service", state: "running", exitCode: null }, { name: "napcat.service", state: "running", exitCode: null }], minutesAgo(0.5), { checked: true });
		const resolved = await evaluate(rule);
		expect(resolved).toHaveLength(1);
		expect(resolved[0]).toMatchObject({ id: opened[0]!.id, status: "RESOLVED" });
	});

	it("says nothing about a server whose marks the check could not read for three intervals", async () => {
		const rule = (await prisma.alertRule.findFirstOrThrow({ where: { teamId: own, metric: "service_down" } })).id;
		await recordServiceReadings(web, [{ name: "maibot.service", state: "failed", exitCode: 1 }, { name: "napcat.service", state: "running", exitCode: null }], minutesAgo(30), { checked: true });
		await recordServiceReadings(web, [{ name: "maibot.service", state: "failed", exitCode: 1 }, { name: "napcat.service", state: "running", exitCode: null }], minutesAgo(20), { checked: true });
		const [incident] = await evaluate(rule);
		expect(incident).toMatchObject({ status: "RESOLVED" });
	});

	it("rests a mark whose service is stopped from the page", async () => {
		await fileServiceAction(admin, db, { action: "stop", name: "maibot.service", acknowledgeRisk: true });
		for (const minutes of [4, 1]) await recordServiceReadings(db, [{ name: "maibot.service", state: "stopped", exitCode: null }], minutesAgo(minutes), { checked: true });
		const { list } = await listServiceWatches(admin, db);
		expect(list.watches).toEqual([expect.objectContaining({ name: "maibot.service", state: "stopped", resting: true, down: false })]);
	});

	it("keeps another customer's member from seeing or setting the marks", async () => {
		await expect(listServiceWatches(outsider, web)).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(markServiceWatch(outsider, web, "evil.service")).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(prisma.serverServiceWatch.count({ where: { serverId: web, name: "evil.service" } })).resolves.toBe(0);
	});

	it("takes the marks along with a deleted server", async () => {
		await prisma.server.delete({ where: { id: db } });
		await expect(prisma.serverServiceWatch.count({ where: { serverId: db } })).resolves.toBe(0);
	});
});
