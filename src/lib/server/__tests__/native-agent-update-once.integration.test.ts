// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../agent/native-release-pin", () => ({
	NATIVE_AGENT_PIN: { tag: "v9.8.7", windows: {
		amd64: { name: "vch-agent-windows-amd64.exe", size: 4096, sha256: "a".repeat(64) },
		arm64: { name: "vch-agent-windows-arm64.exe", size: 4096, sha256: "b".repeat(64) },
	} },
}));
// The Agent's side of the exchange: the update job is written as the dispatch writes it, and its result is the test's.
vi.mock("@/lib/command/agent-dispatch", () => ({ executeCommandWithAgent: mocks.execute }));
vi.mock("@/lib/config/env", async (original) => {
	const actual = await original<typeof import("@/lib/config/env")>();
	return { ...actual, config: { ...actual.config, app: { ...actual.config.app, baseUrl: "https://hub.example.com" } } };
});

import { prisma } from "@/lib/db";
import { closeAdvisoryLockPoolForTests } from "@/lib/concurrency/advisory-lock";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { updateNativeWindowsAgent } from "../agent/native-update";

/** Pressing "update to …" again while the same Agent is being updated: nothing is queued twice, and nothing stays stuck. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("one update of a native Agent at a time", () => {
	const prefix = `w6b-upd-${randomUUID()}`;
	const serverId = `${prefix}-win`;
	const session = { userId: `${prefix}-admin`, username: "admin", currentTeamId: prefix, roles: ["admin"], permissions: ["server:write"], mustChangePassword: false } as SessionPayload;
	const ago = (ms: number) => new Date(Date.now() - ms);

	/** The job a dispatch writes, with the command the update sends. */
	async function writeJob(command: string, data: Record<string, unknown> = {}) {
		return prisma.serverAgentJob.create({ data: { serverId, command, timeoutMs: 60_000, ...data } });
	}

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.create({ data: { id: prefix, slug: prefix, name: prefix } });
		await prisma.user.create({ data: { id: session.userId, username: session.userId, passwordHash: "not-a-login-hash" } });
		await prisma.server.create({ data: {
			id: serverId, name: serverId, teamId: prefix, host: "192.0.2.20", username: "Administrator", operatingSystem: "WINDOWS",
			managementMode: "AGENT", enabled: true, agentTokenHash: "w6b-token-hash", agentVersion: "vch-agent/9.8.6", agentLastSeenAt: new Date(),
		} });
	});

	beforeEach(async () => {
		vi.clearAllMocks();
		await prisma.serverAgentJob.deleteMany({ where: { serverId } });
	});

	afterAll(async () => {
		await prisma.serverAgentJob.deleteMany({ where: { serverId } });
		await prisma.auditLog.deleteMany({ where: { actorId: session.userId } });
		await prisma.server.deleteMany({ where: { id: serverId } });
		await prisma.user.deleteMany({ where: { id: session.userId } });
		await prisma.team.deleteMany({ where: { id: prefix } });
		await closeAdvisoryLockPoolForTests();
		await prisma.$disconnect();
	});

	it("[F5] queues one update when two presses come in the same instant, and says so to the other", async () => {
		let finish!: () => void;
		mocks.execute.mockImplementation(async ({ command }: { command: string }) => {
			await writeJob(command);
			await new Promise<void>((resolve) => { finish = resolve; });
			return { exitCode: 0, stdout: "", stderr: "" };
		});
		const presses = [updateNativeWindowsAgent(serverId, session), updateNativeWindowsAgent(serverId, session)];
		const refused = await Promise.race(presses.map((press) => press.then(() => null, (error: Error) => error)));
		expect(refused?.message).toContain("已经在更新");
		await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
		finish();
		const outcomes = await Promise.allSettled(presses);
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(mocks.execute).toHaveBeenCalledOnce();
		expect(await prisma.serverAgentJob.count({ where: { serverId } })).toBe(1);
	});

	it("[F5] refuses while an update queued before a restart can still be taken or is still swapping the program", async () => {
		mocks.execute.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
		// The command a real press sends, captured once.
		await updateNativeWindowsAgent(serverId, session);
		const command = (mocks.execute.mock.calls[0]![0] as { command: string }).command;
		await prisma.serverAgentJob.deleteMany({ where: { serverId } });
		mocks.execute.mockClear();
		for (const data of [
			{ status: "PENDING", createdAt: ago(30_000) },
			{ status: "CLAIMED", claimedAt: ago(20_000), leaseExpiresAt: new Date(Date.now() + 60_000) },
			{ status: "COMPLETED", exitCode: 0, completedAt: ago(60_000) },
			{ status: "CANCELLED", completedAt: null, exitCode: 130 },
		]) {
			const job = await writeJob(command, data);
			await expect(updateNativeWindowsAgent(serverId, session)).rejects.toThrow("已经在更新");
			await prisma.serverAgentJob.delete({ where: { id: job.id } });
		}
		expect(mocks.execute).not.toHaveBeenCalled();
	});

	it("[F5] lets the next update through once the earlier job will never run, and after a failed one", async () => {
		mocks.execute.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
		await updateNativeWindowsAgent(serverId, session);
		const command = (mocks.execute.mock.calls[0]![0] as { command: string }).command;
		await prisma.serverAgentJob.deleteMany({ where: { serverId } });
		// No Agent takes a pending job past its timeout and grace; a claim whose lease ran out lost its Agent; a
		// finished job's task had its time; a refused download changed nothing.
		await writeJob(command, { status: "PENDING", createdAt: ago(3 * 60_000) });
		await writeJob(command, { status: "CLAIMED", claimedAt: ago(10 * 60_000), leaseExpiresAt: ago(5 * 60_000) });
		await writeJob(command, { status: "COMPLETED", exitCode: 0, completedAt: ago(10 * 60_000) });
		await writeJob(command, { status: "FAILED", exitCode: 1, completedAt: ago(1_000) });
		// An ordinary command on the same server is no update.
		await writeJob("hostname", { status: "PENDING" });
		mocks.execute.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "The download is not the build this hub pins." });
		await expect(updateNativeWindowsAgent(serverId, session)).rejects.toThrow("The download is not the build this hub pins.");
		await expect(updateNativeWindowsAgent(serverId, session)).resolves.toEqual({ version: "vch-agent/9.8.7" });
		expect(mocks.execute).toHaveBeenCalledTimes(3);
	});
});
