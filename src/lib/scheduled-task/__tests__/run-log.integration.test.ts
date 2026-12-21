import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { manualRunKey } from "@/lib/command/approval-identity";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { listScheduledTaskPage } from "../task-list";
import type { SessionScope } from "../task-queries";

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("scheduled run output access", () => {
	const id = randomUUID();
	const actor = id + "-actor";
	const servers = [id + "-a", id + "-b"];
	const session: SessionScope = { userId: id, currentTeamId: id, roles: [], permissions: ["command:read", "server:read"] };
	const list = async (reader = session) => (await listScheduledTaskPage(reader, { locale: "en", t: key => key })).tasks[0]!;
	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.create({ data: { id, name: id, slug: id } });
		await prisma.user.createMany({ data: [id, actor].map(user => ({ id: user, username: user, passwordHash: "unused" })) });
		await prisma.server.createMany({ data: servers.map(server => ({ id: server, name: server, teamId: id, host: "local.test", username: "test" })) });
		await prisma.commandRequest.create({ data: {
			id, teamId: id, title: "Disk check", command: "df", initiatedByType: "USER", origin: "SCHEDULED_TASK", status: "FAILED",
			requesterId: id, idempotencyKey: manualRunKey(actor),
			targets: { create: servers.map((serverId, dispatchOrder) => ({
				serverId, dispatchOrder, status: "FAILED", exitCode: 1 + dispatchOrder, stderr: "PASSWORD=thesecret failed\nother details",
			})) },
		} });
		const dispatchedAt = new Date();
		await prisma.scheduledTask.create({ data: {
			id, createdById: id, teamId: id, name: id, cronExpression: "0 1 * * *", command: "df", serverIds: servers,
			lastRunAt: dispatchedAt, status: "PAUSED", runs: { create: { commandRequestId: id, manual: true, dispatchedAt, status: "FAILED" } },
		} });
	});
	afterAll(async () => {
		await prisma.scheduledTask.deleteMany({ where: { id } });
		await prisma.commandRequest.deleteMany({ where: { id } });
		await prisma.server.deleteMany({ where: { teamId: id } });
		await prisma.user.deleteMany({ where: { id: { in: [id, actor] } } });
		await prisma.team.deleteMany({ where: { id } });
	});
	it("shows the first visible failure with a masked first line and the identities from that run", async () => {
		const task = await list();
		expect(task.recentRuns[0]).toMatchObject({ creatorName: id, triggeredBy: actor });
		expect(task.latestFailure).toEqual({ commandRequestId: id, serverName: servers[0], exitCode: 1, stderr: "PASSWORD=[REDACTED] failed" });
		expect((await list({ ...session, permissions: ["command:read"] })).latestFailure).toBeNull();
		expect((await list({ ...session, userId: actor })).latestFailure).toBeNull();
		await prisma.userServerAccess.create({ data: { userId: id, serverId: servers[0]!, canRead: false } });
		expect((await list()).latestFailure).toMatchObject({ serverName: servers[1], exitCode: 2 });
		await prisma.scheduledTask.update({ where: { id }, data: { createdById: actor } });
		expect((await list({ ...session, userId: actor })).latestFailure).toBeNull();
		await prisma.scheduledTask.update({ where: { id }, data: { lastRunAt: new Date(Date.now() + 10_000) } });
		expect((await list({ ...session, permissions: ["command:approve", "command:read", "server:read"] })).latestFailure).toBeNull();
	});
});
