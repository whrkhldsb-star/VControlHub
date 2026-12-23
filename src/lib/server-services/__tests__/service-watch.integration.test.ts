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
	const [web, db, foreign, lone, bots] = [`${id}-web`, `${id}-db`, `${id}-foreign`, `${id}-lone`, `${id}-bots`];
	// The customer's own people: one manages its notifications, one may only file commands.
	const manager = `${id}-manager`;
	const member = { userId: `${id}-member`, username: `${id}-member`, displayName: "member", roles: ["operator" as const], permissions: ["server:read", "command:create"] as never, currentTeamId: own, mustChangePassword: false };
	const admin = { userId: id, username: id, displayName: id, roles: ["admin" as const], currentTeamId: null, mustChangePassword: false };
	const outsider = { userId: `${id}-out`, username: `${id}-out`, displayName: "out", roles: ["operator" as const], currentTeamId: other, mustChangePassword: false };
	// May file commands, may not write alert rules.
	const filer = { userId: `${id}-filer`, username: `${id}-filer`, displayName: "filer", roles: ["operator" as const], permissions: ["server:read", "command:create"] as never, currentTeamId: quiet, mustChangePassword: false };
	const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

	async function evaluate(ruleId: string, server = web) {
		const rule = await prisma.alertRule.findUniqueOrThrow({ where: { id: ruleId }, select: ALERT_RULE_SELECT });
		await evaluateServiceWatchAlerts([{ ...rule, version: configurationDigest(rule), notifyChannels: await verifiedRuleChannels(rule) }]);
		return prisma.alertIncident.findMany({ where: { ruleId, serverId: server } });
	}

	beforeAll(async () => {
		assertDisposableTestDatabase();
		for (const team of [own, other, quiet]) await prisma.team.create({ data: { id: team, name: team, slug: team } });
		for (const user of [admin, outsider, filer]) await prisma.user.create({ data: { id: user.userId, username: user.username, passwordHash: "fixture" } });
		const agent = { host: "fixture.invalid", username: "root", managementMode: "AGENT" as const, onboardingStatus: "READY" as const, agentLastSeenAt: new Date(), operatingSystem: "LINUX" as const };
		for (const [userId, permissions] of [[manager, ["notification:manage"]], [member.userId, ["server:read", "command:create"]]] as const) {
			await prisma.identityTemplate.create({ data: { id: userId, name: userId, permissions: [...permissions] } });
			await prisma.user.create({ data: { id: userId, username: userId, passwordHash: "fixture", teamMembership: { create: { teamId: own, identityTemplateId: userId } } } });
		}
		for (const [server, teamId] of [[web, own], [db, own], [bots, own], [foreign, other], [lone, quiet]] as const) await prisma.server.create({ data: { ...agent, id: server, name: server, teamId } });
		await prisma.alertRule.create({ data: { name: `${id} offline`, metric: "server_offline", operator: "eq", threshold: 1, notifyChannels: ["in_app"], teamId: own, cooldownMinutes: 15, escalationMinutes: 30 } });
	});
	afterAll(async () => {
		await prisma.alertRule.deleteMany({ where: { teamId: { in: [own, other, quiet] } } });
		await prisma.setting.deleteMany({ where: { key: { in: [own, other, quiet].map((team) => `alerts.serviceDownRuleCreated:${team}`) } } });
		await prisma.commandRequest.deleteMany({ where: { requesterId: { in: [admin.userId, outsider.userId, filer.userId] } } });
		await prisma.auditLog.deleteMany({ where: { actorId: { in: [admin.userId, outsider.userId, filer.userId] } } });
		await prisma.server.deleteMany({ where: { teamId: { in: [own, other, quiet] } } });
		await prisma.user.deleteMany({ where: { id: { in: [admin.userId, outsider.userId, filer.userId, manager, member.userId] } } });
		await prisma.identityTemplate.deleteMany({ where: { id: { in: [manager, member.userId] } } });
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

	it("does not hand the platform's own webhook to a customer whose member marks the first service", async () => {
		const platform = await prisma.alertRule.create({ data: { name: `${id} platform offline`, metric: "server_offline", operator: "eq", threshold: 1, notifyChannels: ["in_app", "webhook"], webhookUrl: "https://hook.invalid/platform", teamId: null, cooldownMinutes: 15, escalationMinutes: 30, createdAt: new Date(0) } });
		try {
			const { server } = await markServiceWatch(outsider, foreign, "nginx.service");
			await ensureServiceDownRule(outsider, server);
			const rule = await prisma.alertRule.findFirstOrThrow({ where: { teamId: other, metric: "service_down" } });
			expect(rule).toMatchObject({ notifyChannels: ["in_app"], webhookUrl: null });
		} finally {
			await prisma.alertRule.delete({ where: { id: platform.id } });
		}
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

	it("tells whoever marked the service beside the rule's audience, again when a further one stops, and when all run", async () => {
		const rule = (await prisma.alertRule.findFirstOrThrow({ where: { teamId: own, metric: "service_down" } })).id;
		await markServiceWatch(member, bots, "maibot.service");
		await markServiceWatch(admin, bots, "napcat.service");
		const read = (minutes: number, maibot: "running" | "failed", napcat: "running" | "restarting") => recordServiceReadings(bots, [
			{ name: "maibot.service", state: maibot, exitCode: maibot === "failed" ? 1 : null }, { name: "napcat.service", state: napcat, exitCode: null },
		], minutesAgo(minutes), { checked: true });
		const told = async (type: "server_alert" | "alert_resolved") => (await prisma.notification.findMany({ where: { type, userId: { in: [manager, member.userId] }, actionUrl: { endsWith: `=${opened!.id}` } }, orderBy: { createdAt: "asc" } }))
			.map(({ userId, messageParams, teamId }) => ({ to: userId === manager ? "manager" : "member", services: (messageParams as { services?: string }).services, teamId }));

		await read(8, "running", "running");
		await read(5, "failed", "running");
		await read(3, "failed", "running");
		const [opened] = await evaluate(rule, bots);
		expect(opened).toMatchObject({ status: "OPEN", value: 1 });
		const first = await told("server_alert");
		expect(first.map(({ to }) => to).sort()).toEqual(["manager", "member"]);
		expect(first.every(({ services, teamId }) => services === "maibot.service" && teamId === own)).toBe(true);

		// Somebody took it over; the next service that stops is news all the same, once.
		await prisma.alertIncident.update({ where: { id: opened!.id }, data: { status: "ACKNOWLEDGED", acknowledgedAt: new Date(), acknowledgedById: manager } });
		await read(2, "failed", "restarting");
		await read(1, "failed", "restarting");
		expect(await evaluate(rule, bots)).toMatchObject([{ id: opened!.id, status: "OPEN", value: 2, level: 1, acknowledgedById: null }]);
		await evaluate(rule, bots);
		const second = (await told("server_alert")).slice(2);
		expect(second.map(({ to }) => to).sort()).toEqual(["manager", "member"]);
		expect(second.every(({ services }) => services === "maibot.service, napcat.service")).toBe(true);

		// One of the two is back: the alert goes on and says nothing new.
		await read(0.5, "running", "restarting");
		expect(await evaluate(rule, bots)).toMatchObject([{ status: "OPEN", value: 1 }]);
		expect(await told("server_alert")).toHaveLength(4);
		await read(0.2, "running", "running");
		expect(await evaluate(rule, bots)).toMatchObject([{ status: "RESOLVED" }]);
		expect((await told("alert_resolved")).map(({ to }) => to).sort()).toEqual(["manager", "member"]);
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

	it("rests a mark whose service a command stopped, whoever filed it, and not one whose command did more", async () => {
		const names = ["typed.service", "deployed.service", "crashed.service"];
		for (const name of names) await markServiceWatch(admin, db, name);
		const read = (minutes: number, state: "running" | "stopped") => recordServiceReadings(db, names.map((name) => ({ name, state, exitCode: null })), minutesAgo(minutes), { checked: true });
		await read(9, "running");
		for (const [command, minutes] of [["systemctl stop crashed", 60], ["sudo -n systemctl stop typed.service && systemctl status typed.service", 8], ["systemctl stop deployed && ./deploy.sh", 8]] as const) {
			await prisma.commandRequest.create({ data: { requesterId: admin.userId, teamId: own, title: command, command, status: "COMPLETED", origin: "AI_CHAT", initiatedByType: "ASSISTANT",
				targets: { create: { serverId: db, status: "COMPLETED", exitCode: 0, finishedAt: minutesAgo(minutes) } } } });
		}
		for (const minutes of [7, 4]) await read(minutes, "stopped");
		const { list } = await listServiceWatches(admin, db);
		const state = Object.fromEntries(list.watches.filter(({ name }) => names.includes(name)).map(({ name, resting, down }) => [name, { resting, down }]));
		expect(state).toEqual({
			"typed.service": { resting: true, down: false },
			"deployed.service": { resting: false, down: true },
			// Stopped by a command an hour ago, seen running since: this time it stopped by itself.
			"crashed.service": { resting: false, down: true },
		});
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
