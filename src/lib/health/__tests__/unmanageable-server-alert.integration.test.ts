// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { configurationDigest } from "@/lib/alert/channel-grants";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

import { ALERT_RULE_SELECT, evaluateAlertRule, type AlertRuleContext, type EvaluatedAlertRule } from "../alert-rule-evaluation";

/**
 * sshd stopped, the port still answers: the platform can run nothing there. The offline rule opens one incident
 * for it after its duration and a second failed sample, says the host still answers, and closes it on its own once
 * management works again. Real PostgreSQL; the samples are the collector's shapes for those two states.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a server whose host answers but which cannot be managed", () => {
	const teamId = `unmanaged-${randomUUID()}`;
	const serverId = `${teamId}-server`;
	const rules: string[] = [];
	const sample = (state: "unmanageable" | "managed") => ({
		serverId, serverName: "r2-down", host: "192.0.2.9", enabled: true, latencyMs: 27, probeStatus: "ok", lastCheck: new Date().toISOString(),
		...(state === "managed"
			? { status: "healthy", cpu: 5 }
			: { status: "warning", errorKind: "ssh", errorDetail: "SSH connection closed before handshake completed", error: "SSH unreachable (host online, RTT 27ms)" }),
	});
	const evaluate = async (ruleId: string, state: "unmanageable" | "managed") => {
		const stored = await prisma.alertRule.findUniqueOrThrow({ where: { id: ruleId }, select: ALERT_RULE_SELECT });
		const rule = { ...stored, version: configurationDigest(await prisma.alertRule.findUniqueOrThrow({ where: { id: ruleId } })), notifyChannels: [] };
		const open = await prisma.alertIncident.findMany({ where: { ruleId, status: { in: ["OPEN", "ACKNOWLEDGED"] } }, select: { fingerprint: true } });
		const context: AlertRuleContext = {
			servers: [sample(state)] as never,
			openFingerprints: new Set(open.map((incident) => incident.fingerprint)),
			serverIdsForTeam: async () => new Set([serverId]),
		};
		await evaluateAlertRule(rule as unknown as EvaluatedAlertRule, context);
	};
	const incidents = (ruleId: string) => prisma.alertIncident.findMany({ where: { ruleId }, orderBy: { createdAt: "asc" } });
	/** The rule's first failed sample of this server, moved back as if that much time had passed. */
	const age = async (ruleId: string, seconds: number) => {
		const { matchState } = await prisma.alertRule.findUniqueOrThrow({ where: { id: ruleId } });
		const first = Date.parse((matchState as Record<string, string>)[serverId]!);
		await prisma.alertRule.update({ where: { id: ruleId }, data: { matchState: { [serverId]: new Date(first - seconds * 1000).toISOString() } } });
	};
	const offlineRule = async (durationSeconds: number) => {
		const rule = await prisma.alertRule.create({ data: {
			name: `${teamId} offline ${durationSeconds}`, metric: "server_offline", operator: "gte", threshold: 1, durationSeconds, teamId, notifyChannels: ["in_app"],
		} });
		rules.push(rule.id);
		return rule.id;
	};

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
		await prisma.server.create({ data: { id: serverId, teamId, name: "r2-down", host: "192.0.2.9", port: 22, username: "test", tags: [] } });
	});

	afterAll(async () => {
		await prisma.alertIncident.deleteMany({ where: { serverId } });
		await prisma.alertRule.deleteMany({ where: { id: { in: rules } } });
		await prisma.server.deleteMany({ where: { id: serverId } });
		await prisma.team.deleteMany({ where: { id: teamId } });
		await prisma.$disconnect();
	});

	it("[F-21] opens one incident after the rule's duration, says the host still answers, and closes it when management works", async () => {
		const ruleId = await offlineRule(60);
		await evaluate(ruleId, "unmanageable");
		expect(await incidents(ruleId)).toHaveLength(0);
		await age(ruleId, 61);
		await evaluate(ruleId, "unmanageable");
		const [incident, ...others] = await incidents(ruleId);
		expect(others).toHaveLength(0);
		expect(incident).toMatchObject({ status: "OPEN", metric: "server_offline", serverId });
		expect(incident!.title).toMatch(/r2-down (无法管理|not manageable)$/);
		expect(incident!.message).toMatch(/主机仍在线（往返 27 毫秒）|the host still answers \(round trip 27 ms\)/);
		expect(incident!.message).toContain("SSH connection closed before handshake completed");
		// Every later failed sample refreshes that incident: never a second one for this rule and server.
		await evaluate(ruleId, "unmanageable");
		await evaluate(ruleId, "unmanageable");
		expect(await incidents(ruleId)).toHaveLength(1);
		await evaluate(ruleId, "managed");
		expect(await incidents(ruleId)).toMatchObject([{ status: "RESOLVED" }]);
	});

	it("[F-21] waits for a second failed sample in a row even when the rule has no duration", async () => {
		const ruleId = await offlineRule(0);
		await evaluate(ruleId, "unmanageable");
		expect(await incidents(ruleId)).toHaveLength(0);
		// A sample that worked in between starts the count again.
		await evaluate(ruleId, "managed");
		await evaluate(ruleId, "unmanageable");
		expect(await incidents(ruleId)).toHaveLength(0);
		await evaluate(ruleId, "unmanageable");
		expect(await incidents(ruleId)).toMatchObject([{ status: "OPEN" }]);
	});
});
