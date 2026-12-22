// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { listServerTraffic } from "../server-traffic";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("each server's traffic from its newest stored sample (PostgreSQL)", () => {
	const teamId = `traffic-latest-${randomUUID().slice(0, 8)}`;
	const otherTeam = `${teamId}-other`;
	const session = { userId: `${teamId}-reader`, roles: ["viewer" as const], currentTeamId: teamId, permissions: ["server:read" as const] };
	// 12:00 on the 20th in Asia/Shanghai: well inside a month that began at 16:00 UTC on the last day of November.
	const now = new Date("2026-12-20T04:00:00.000Z");
	const month = new Date("2026-11-30T16:00:00.000Z");
	const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);
	const id = (name: string) => `${teamId}-${name}`;
	const sample = { netIface: "eth0", netRxBytes: BigInt(5_000), netTxBytes: BigInt(7_000), rxRateBps: 100, txRateBps: 200, rateIntervalSeconds: 300, periodStart: month, periodSince: month, periodRxBytes: BigInt(3_000), periodTxBytes: BigInt(4_000) };

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.createMany({ data: [teamId, otherTeam].map((team) => ({ id: team, slug: team, name: team })) });
		const server = (name: string, team = teamId, extra = {}) => ({ id: id(name), teamId: team, name, host: `${name}.test`, username: "test", ...extra });
		await prisma.server.createMany({ data: [
			server("a-online", teamId, { trafficQuotaBytes: BigInt(10_000), trafficQuotaMode: "out" }), server("b-windows", teamId, { operatingSystem: "WINDOWS", managementMode: "AGENT" }),
			server("c-offline"), server("d-stopped"), server("e-new"), server("f-last-month"), server("g-counted-late"), server("h-disabled", teamId, { enabled: false }), server("i-foreign", otherTeam),
		] });
		await prisma.serverMetricLatest.createMany({ data: [
			{ ...sample, serverId: id("a-online"), online: true, checkedAt: ago(60), metricsAt: ago(60), intervalSeconds: 300 },
			{ ...sample, serverId: id("b-windows"), online: true, checkedAt: ago(30), metricsAt: ago(30), intervalSeconds: 60, netIface: "以太网", netRxBytes: BigInt("9007199254740993") },
			{ ...sample, serverId: id("c-offline"), online: false, offlineReason: "unreachable", checkedAt: ago(60), metricsAt: ago(7_200), intervalSeconds: 300 },
			{ ...sample, serverId: id("d-stopped"), online: true, checkedAt: ago(4_000), metricsAt: ago(4_000), intervalSeconds: 300 },
			{ ...sample, serverId: id("f-last-month"), online: true, checkedAt: ago(60), metricsAt: ago(60), intervalSeconds: 300, periodStart: new Date("2026-10-31T16:00:00.000Z") },
			{ ...sample, serverId: id("g-counted-late"), online: true, checkedAt: ago(60), metricsAt: ago(60), intervalSeconds: 300, periodSince: ago(86_400), rxRateBps: null, txRateBps: null },
			{ ...sample, serverId: id("h-disabled"), online: true, checkedAt: ago(60), metricsAt: ago(60) },
			{ ...sample, serverId: id("i-foreign"), online: true, checkedAt: ago(60), metricsAt: ago(60) },
		] });
	});

	afterAll(async () => {
		await prisma.server.deleteMany({ where: { teamId: { in: [teamId, otherTeam] } } });
		await prisma.team.deleteMany({ where: { id: { in: [teamId, otherTeam] } } });
		await prisma.$disconnect();
	});

	it("gives what each server moves now and has moved this month, without asking any of them", async () => {
		const { servers, truncated } = await listServerTraffic(session, now);
		const byName = new Map(servers.map((server) => [server.serverName, server]));
		expect(truncated).toBe(false);
		expect([...byName.keys()]).toEqual(["a-online", "b-windows", "c-offline", "d-stopped", "e-new", "f-last-month", "g-counted-late"]);
		expect(byName.get("a-online")).toMatchObject({
			state: "online", iface: "eth0", rxRate: 100, txRate: 200, rxBytes: 5_000, monthRxBytes: 3_000, monthTxBytes: 4_000, monthSince: null,
			quotaBytes: 10_000, quotaMode: "out", sampledAt: ago(60).toISOString(),
		});
		// Windows has its figures from the Agent; a counter beyond a JSON number stays exact.
		expect(byName.get("b-windows")).toMatchObject({ state: "online", iface: "以太网", rxRate: 100, rxBytes: "9007199254740993" });
	});

	it("shows no rate for a server whose newest sample says nothing about now, and keeps its month", async () => {
		const byName = new Map((await listServerTraffic(session, now)).servers.map((server) => [server.serverName, server]));
		expect(byName.get("c-offline")).toMatchObject({ state: "offline", rxRate: null, txRate: null, monthRxBytes: 3_000, sampledAt: ago(7_200).toISOString() });
		expect(byName.get("d-stopped")).toMatchObject({ state: "stale", rxRate: null, monthTxBytes: 4_000 });
		expect(byName.get("e-new")).toMatchObject({ state: "unknown", rxRate: null, monthRxBytes: null, sampledAt: null, iface: null });
	});

	it("does not pass last month's total or a late start off as this month's", async () => {
		const byName = new Map((await listServerTraffic(session, now)).servers.map((server) => [server.serverName, server]));
		expect(byName.get("f-last-month")).toMatchObject({ state: "online", monthRxBytes: null, monthTxBytes: null, monthSince: null });
		expect(byName.get("g-counted-late")).toMatchObject({ rxRate: null, monthRxBytes: 3_000, monthSince: ago(86_400).toISOString() });
	});
});
