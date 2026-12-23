// @vitest-environment node
/**
 * Taking one server out of a rule, against a real, isolated PostgreSQL (RUN_DATABASE_INTEGRATION_TESTS=1, loopback
 * host, database name containing audit/test/_ci).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const { buildAlertFingerprint } = await import("../incidents");
const { leaveServerOut } = await import("../leave-server-out");
const { updateAlertRule } = await import("../service");

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a server taken out of an alert rule (PostgreSQL)", () => {
	const prefix = `leave-${randomUUID().slice(0, 8)}`;
	const [team, other] = [`${prefix}-team`, `${prefix}-other`];
	const [busy, calm, foreign] = [`${prefix}-busy`, `${prefix}-calm`, `${prefix}-foreign`];
	const session = { userId: `${prefix}-admin`, roles: ["admin" as const], currentTeamId: team };
	const statusOf = async (ruleId: string, serverId: string) =>
		(await prisma.alertIncident.findUniqueOrThrow({ where: { fingerprint: buildAlertFingerprint(ruleId, serverId, "cpu_usage") } })).status;

	/** A rule with an open incident on both servers. */
	async function openRule(name: string, serverIds: string[]) {
		const id = `${prefix}-${name}`;
		await prisma.alertRule.create({ data: { id, name, metric: "cpu_usage", operator: "gte", threshold: 90, notifyChannels: ["in_app"], teamId: team, serverIds } });
		await prisma.alertIncident.createMany({ data: [busy, calm].map((serverId) => ({
			fingerprint: buildAlertFingerprint(id, serverId, "cpu_usage"), ruleId: id, serverId, serverName: serverId, metric: "cpu_usage",
			operator: "gte", threshold: 90, value: 95, title: "t", message: "m",
		})) });
		return id;
	}

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.createMany({ data: [team, other].map((id) => ({ id, name: id, slug: id })) });
		await prisma.server.createMany({ data: [[busy, team], [calm, team], [foreign, other]].map(([id, teamId]) => ({ id: id!, name: id!, teamId, host: "127.0.0.1", port: 1, username: "root", tags: [] })) });
	});
	beforeEach(() => prisma.alertRule.deleteMany({ where: { id: { startsWith: prefix } } }));
	afterAll(async () => {
		await prisma.alertRule.deleteMany({ where: { id: { startsWith: prefix } } });
		await prisma.server.deleteMany({ where: { id: { startsWith: prefix } } });
		await prisma.team.deleteMany({ where: { id: { in: [team, other] } } });
		await prisma.$disconnect();
	});

	it("leaves it out of a rule for every server, closes its incident alone, and changes nothing the second time", async () => {
		const id = await openRule("every", []);
		await expect(leaveServerOut(id, busy, session)).resolves.toMatchObject({ paused: false, rule: { serverIds: [], excludedServerIds: [busy], enabled: true } });
		expect(await statusOf(id, busy)).toBe("RESOLVED");
		expect(await statusOf(id, calm)).toBe("OPEN");
		const { updatedAt } = await prisma.alertRule.findUniqueOrThrow({ where: { id } });
		await leaveServerOut(id, busy, session);
		expect(await prisma.alertRule.findUniqueOrThrow({ where: { id } })).toMatchObject({ excludedServerIds: [busy], updatedAt });
	});

	it("takes it off a list of names, and pauses a rule that has no other server: an empty list would mean every one", async () => {
		const id = await openRule("named", [busy, calm]);
		await expect(leaveServerOut(id, busy, session)).resolves.toMatchObject({ paused: false, rule: { serverIds: [calm], excludedServerIds: [], enabled: true } });
		expect([await statusOf(id, busy), await statusOf(id, calm)]).toEqual(["RESOLVED", "OPEN"]);
		await expect(leaveServerOut(id, calm, session)).resolves.toMatchObject({ paused: true, rule: { serverIds: [calm], enabled: false } });
		expect(await statusOf(id, calm)).toBe("RESOLVED");
	});

	it("takes a customer's server out of the platform's own rule for an administrator who has that customer selected, and for nobody else", async () => {
		const id = await openRule("platform", []);
		await prisma.alertRule.update({ where: { id }, data: { teamId: null } });
		await expect(leaveServerOut(id, busy, { ...session, roles: ["operator"] })).rejects.toMatchObject({ status: 404 });
		await expect(leaveServerOut(id, busy, session)).resolves.toMatchObject({ paused: false, rule: { teamId: null, excludedServerIds: [busy] } });
		expect([await statusOf(id, busy), await statusOf(id, calm)]).toEqual(["RESOLVED", "OPEN"]);
	});

	it("neither reaches another customer's rule nor takes another customer's server, and keeps one that has gone since", async () => {
		const id = await openRule("scoped", []);
		await expect(leaveServerOut(id, busy, { ...session, roles: ["operator"], currentTeamId: other })).rejects.toMatchObject({ status: 404 });
		await expect(updateAlertRule(id, { excludedServerIds: [foreign] }, session)).rejects.toMatchObject({ status: 400 });
		// A server left out earlier may have been deleted or moved: the rule can still be edited.
		await prisma.alertRule.update({ where: { id }, data: { excludedServerIds: ["deleted-since"] } });
		await expect(updateAlertRule(id, { excludedServerIds: ["deleted-since", busy] }, session)).resolves.toMatchObject({ excludedServerIds: ["deleted-since", busy] });
	});
});
