// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth/session";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

import { listOperationTaskResult } from "../service";

/**
 * Every command request that ran has a `command.execution` job. The task centre, its counts and the MCP list are
 * built from the same sources: the command must appear once there, with or without filters, on any page.
 */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("a command is listed and counted once, not again as its execution job", () => {
	const prefix = `w6b-once-${randomUUID()}`;
	const reader: SessionPayload = {
		userId: prefix, username: prefix, roles: [], mustChangePassword: false, currentTeamId: prefix,
		permissions: ["task:read", "command:read", "server:read"],
	};
	const base = Date.parse("2026-12-01T00:00:00Z");
	const statuses = ["COMPLETED", "FAILED", "RUNNING", "COMPLETED"] as const;
	const commandIds = statuses.map((_, index) => `${prefix}-c${index}`);

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
		await prisma.user.create({ data: { id: prefix, username: prefix, passwordHash: "not-a-login-hash" } });
		for (const [index, status] of statuses.entries()) {
			const createdAt = new Date(base + index * 60_000);
			await prisma.commandRequest.create({ data: {
				id: commandIds[index]!, title: `${prefix} command ${index}`, command: "uptime", requesterId: prefix, teamId: prefix,
				initiatedByType: "USER", origin: "API", status, createdAt,
			} });
			// Its job, written a moment later, as the dispatch does.
			await prisma.job.create({ data: {
				id: `${prefix}-j${index}`, type: "command.execution", title: `Execute command ${commandIds[index]}`,
				payload: { commandRequestId: commandIds[index]!, executionEpoch: 0 }, status: status === "RUNNING" ? "RUNNING" : status,
				maxAttempts: 1, createdBy: prefix, teamId: prefix, createdAt: new Date(createdAt.getTime() + 1_000),
			} });
		}
		// Ordinary work of another kind stays a job of its own.
		await prisma.job.create({ data: {
			id: `${prefix}-backup`, type: "backup.create", title: "backup", payload: {}, status: "COMPLETED", createdBy: prefix, teamId: prefix,
			createdAt: new Date(base - 60_000),
		} });
	});

	afterAll(async () => {
		await prisma.job.deleteMany({ where: { createdBy: prefix } });
		await prisma.commandRequest.deleteMany({ where: { requesterId: prefix } });
		await prisma.user.deleteMany({ where: { id: prefix } });
		await prisma.team.deleteMany({ where: { id: prefix } });
		await prisma.$disconnect();
	});

	it("[F10] lists each command once and counts it once", async () => {
		const result = await listOperationTaskResult({ limit: 50 }, reader);
		expect(result.tasks.filter((task) => task.taskType === "command.execution")).toEqual([]);
		expect(result.tasks.filter((task) => task.source === "command").map((task) => task.sourceId).sort()).toEqual([...commandIds].sort());
		expect(result.tasks.map((task) => task.sourceId)).toContain(`${prefix}-backup`);
		expect(result.counts).toMatchObject({ all: statuses.length + 1, running: 1, failed: 1 });
	});

	it("[F10] keeps filters and pages free of the execution jobs", async () => {
		// The newest three tasks are the three newest commands, not commands interleaved with their jobs.
		const page = await listOperationTaskResult({ limit: 3 }, reader);
		expect(page.tasks.map((task) => task.sourceId)).toEqual([commandIds[3], commandIds[2], commandIds[1]]);
		const failed = await listOperationTaskResult({ limit: 10, status: "failed" }, reader);
		expect(failed.tasks.map((task) => task.sourceId)).toEqual([commandIds[1]]);
		const attention = await listOperationTaskResult({ limit: 10, sort: "attention" }, reader);
		expect(attention.tasks.filter((task) => task.taskType === "command.execution")).toEqual([]);
		expect(attention.tasks.slice(0, 2).map((task) => task.sourceId).sort()).toEqual([commandIds[1], commandIds[2]].sort());
	});

	it("[F10] leaves the job row to a reader who cannot read commands: it is the only one they have", async () => {
		const jobsOnly: SessionPayload = { ...reader, permissions: ["task:read"] };
		const result = await listOperationTaskResult({ limit: 50 }, jobsOnly);
		expect(result.tasks.filter((task) => task.source === "command")).toEqual([]);
		expect(result.tasks.filter((task) => task.taskType === "command.execution")).toHaveLength(statuses.length);
		expect(result.counts.all).toBe(statuses.length + 1);
	});
});
