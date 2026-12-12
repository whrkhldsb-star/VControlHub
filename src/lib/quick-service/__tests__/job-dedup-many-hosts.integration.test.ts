// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { enqueueQuickServiceJob, QUICK_SERVICE_JOB_TYPE } from "../job-worker";
import { readQuickServiceJobStates } from "../job-status-query";

/**
 * One app, many hosts. The active-job check read the app's first 20 jobs
 * and then looked for this host among them: with 20 other hosts queued, a
 * second start for host 21 was queued again instead of reused.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("quick service job reuse with many hosts (PostgreSQL)", () => {
	const slug = `qsdedup-${randomUUID().slice(0, 8)}`;

	beforeAll(async () => {
		const database = new URL(process.env.DATABASE_URL!);
		if (!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) || !/audit|test|_ci/.test(database.pathname)) {
			throw new Error("requires an isolated loopback audit/test database");
		}
		await prisma.job.createMany({
			data: Array.from({ length: 21 }, (_, i) => ({
				type: QUICK_SERVICE_JOB_TYPE,
				title: `start ${i}`,
				status: "PENDING" as const,
				createdAt: new Date(Date.now() - (30 - i) * 1000),
				payload: { action: "start", slug, instanceKey: `server:host-${i}`, serverId: `host-${i}` },
			})),
		});
	});
	afterAll(async () => {
		await prisma.job.deleteMany({ where: { type: QUICK_SERVICE_JOB_TYPE, payload: { path: ["slug"], equals: slug } } });
		await closeAdvisoryLockPoolForTests();
		await prisma.$disconnect();
	});

	it("can poll all 21 queued starts together and omit an inaccessible job in the last batch", async () => {
		const rows = await prisma.job.findMany({
			where: { type: QUICK_SERVICE_JOB_TYPE, payload: { path: ["slug"], equals: slug } },
			orderBy: { createdAt: "asc" }, select: { id: true },
		});
		const ids = rows.map(row => row.id);
		const viewer = { userId: "admin", roles: ["admin" as const], currentTeamId: null };
		const states = await readQuickServiceJobStates(ids, viewer);
		expect(states).toHaveLength(21);
		expect(states).toContainEqual({ id: ids[20], status: "pending", action: "start", slug, error: null });
		const archived = await prisma.team.create({ data: { name: slug, slug, deletedAt: new Date() } });
		try {
			await prisma.job.update({ where: { id: ids[20] }, data: { teamId: archived.id } });
			const scoped = await readQuickServiceJobStates(ids, viewer);
			expect(scoped).toHaveLength(20);
			expect(scoped.some(state => state.id === ids[20])).toBe(false);
		} finally {
			await prisma.team.delete({ where: { id: archived.id } });
		}
	});

	it("hides a requester's previous customer failure after reassignment and enforces server grants for peers", async () => {
		const user = await prisma.user.create({ data: { username: slug, passwordHash: "fixture" } });
		const a = await prisma.team.create({ data: { name: slug, slug: slug + "-a" } });
		const b = await prisma.team.create({ data: { name: slug, slug: slug + "-b" } });
		const session = { userId: user.id, roles: [], currentTeamId: b.id };
		const server = await prisma.server.create({ data: { name: slug, teamId: b.id, host: slug + ".test", username: "fixture" } });
		const job = await prisma.job.create({ data: {
			type: QUICK_SERVICE_JOB_TYPE, title: slug, status: "FAILED", errorMessage: "private failure", createdBy: user.id,
			teamId: a.id, payload: { action: "start", slug, serverId: server.id },
		} });
		try {
			const read = (currentTeamId: string | null) => readQuickServiceJobStates([job.id], { ...session, currentTeamId });
			// The server already belongs to B. Even the creator in A lost visibility.
			expect(await read(a.id)).toEqual([]);
			expect(await read(b.id)).toEqual([]);
			expect(await read(null)).toEqual([]);
			await prisma.job.update({ where: { id: job.id }, data: { teamId: b.id, createdBy: null } });
			expect(await read(b.id)).toMatchObject([{ error: null }]);
			await prisma.userServerAccess.create({ data: { serverId: server.id, userId: user.id, canConnect: false } });
			expect(await read(b.id)).toEqual([]);
		} finally {
			await prisma.job.delete({ where: { id: job.id } });
			await prisma.server.delete({ where: { id: server.id } });
			await prisma.user.delete({ where: { id: user.id } });
			await prisma.team.deleteMany({ where: { id: { in: [a.id, b.id] } } });
		}
	});

	it("reuses host 21's queued start", async () => {
		const result = await enqueueQuickServiceJob({ title: "start again", payload: { action: "start", slug, instanceKey: "server:host-20", serverId: "host-20" } as never });
		expect(result.reused).toBe(true);
		expect(await prisma.job.count({ where: { type: QUICK_SERVICE_JOB_TYPE, payload: { path: ["slug"], equals: slug } } })).toBe(21);
	});
});
