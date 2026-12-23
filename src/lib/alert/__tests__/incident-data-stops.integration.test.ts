// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

import { incidentDataStops } from "../incident-access";

/**
 * A CPU incident stays open on a server whose samples stopped carrying values: the incident says since when, instead
 * of standing beside its last value as if it were current. Real PostgreSQL.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("an open measurement incident of a server that sends no data", () => {
	const teamId = `data-stops-${randomUUID()}`;
	const silent = `${teamId}-silent`;
	const measured = `${teamId}-measured`;
	let ruleId = "";
	const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
	const incident = (serverId: string, metric: string, status: "OPEN" | "RESOLVED" = "OPEN") => ({
		id: `${serverId}-${metric}-${status}`, fingerprint: `${ruleId}:${serverId}:${metric}:${status}`, ruleId, serverId, serverName: serverId,
		metric, operator: "gte", threshold: 90, value: 95, status, title: "t", message: "m",
	});

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.create({ data: { id: teamId, name: teamId, slug: teamId } });
		for (const id of [silent, measured]) {
			await prisma.server.create({ data: { id, teamId, name: id, host: "192.0.2.10", port: 22, username: "test", tags: [] } });
		}
		ruleId = (await prisma.alertRule.create({ data: { name: `${teamId} cpu`, metric: "cpu_usage", operator: "gte", threshold: 90, teamId, notifyChannels: ["in_app"] } })).id;
		await prisma.metricSnapshot.createMany({ data: [
			{ serverId: silent, teamId, cpuUsage: 95, memUsage: 40, diskUsage: 20, isOnline: true, intervalSeconds: 300, probeStatus: "ok", createdAt: at(30) },
			{ serverId: silent, teamId, cpuUsage: 0, memUsage: 0, diskUsage: 0, isOnline: false, intervalSeconds: 300, probeStatus: "ok", createdAt: at(25) },
			{ serverId: silent, teamId, cpuUsage: 0, memUsage: 0, diskUsage: 0, isOnline: false, intervalSeconds: 300, probeStatus: "ok", createdAt: at(1) },
			{ serverId: measured, teamId, cpuUsage: 0, memUsage: 0, diskUsage: 0, isOnline: false, intervalSeconds: 300, probeStatus: "failed", createdAt: at(10) },
			{ serverId: measured, teamId, cpuUsage: 96, memUsage: 40, diskUsage: 20, isOnline: true, intervalSeconds: 300, probeStatus: "ok", createdAt: at(1) },
		] });
		await prisma.alertIncident.createMany({ data: [
			incident(silent, "cpu_usage"), incident(silent, "server_offline"), incident(silent, "mem_usage", "RESOLVED"), incident(measured, "cpu_usage"),
		] });
	});

	afterAll(async () => {
		await prisma.alertIncident.deleteMany({ where: { ruleId } });
		await prisma.alertRule.deleteMany({ where: { id: ruleId } });
		await prisma.metricSnapshot.deleteMany({ where: { serverId: { in: [silent, measured] } } });
		await prisma.server.deleteMany({ where: { teamId } });
		await prisma.team.deleteMany({ where: { id: teamId } });
	});

	it("[F-21] says since when the server sent its last values, only for its open measurement incidents", async () => {
		const rows = await prisma.alertIncident.findMany({ where: { ruleId } });
		const stops = await incidentDataStops(rows);
		expect([...stops.keys()]).toEqual([`${silent}-cpu_usage-OPEN`]);
		expect(stops.get(`${silent}-cpu_usage-OPEN`)?.getTime()).toBeCloseTo(at(30).getTime(), -4);
	});

	it("has no time to give when no sample with values is kept", async () => {
		await prisma.metricSnapshot.deleteMany({ where: { serverId: silent, isOnline: true } });
		const stops = await incidentDataStops(await prisma.alertIncident.findMany({ where: { ruleId } }));
		expect(stops.get(`${silent}-cpu_usage-OPEN`)).toBeNull();
	});
});
