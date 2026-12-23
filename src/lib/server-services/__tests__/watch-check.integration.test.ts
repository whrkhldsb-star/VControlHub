// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

const mocks = vi.hoisted(() => ({ runDirectServerCommand: vi.fn() }));
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand: mocks.runDirectServerCommand }));

const { checkWatchedServices } = await import("../watch-check");

/** Which servers the scheduled check reads, what it records, and that it files nothing. */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("the check of the watched services", () => {
	const id = randomUUID();
	const team = `${id}-team`;
	const [marked, off, maintained, unmarked, gone] = [`${id}-marked`, `${id}-off`, `${id}-maintained`, `${id}-unmarked`, `${id}-gone`] as const;
	const deadTeam = `${id}-dead`;
	const unit = (name: string, active: string, sub: string) => `Names=${name}\nId=${name}\nLoadState=loaded\nActiveState=${active}\nSubState=${sub}\nUnitFileState=enabled\nNRestarts=0\nResult=success\nExecMainStatus=0\n`;

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.create({ data: { id: team, name: team, slug: team } });
		await prisma.team.create({ data: { id: deadTeam, name: deadTeam, slug: deadTeam, deletedAt: new Date() } });
		const agent = { host: "fixture.invalid", username: "root", managementMode: "AGENT" as const, onboardingStatus: "READY" as const, agentLastSeenAt: new Date(), operatingSystem: "LINUX" as const };
		for (const [server, enabled, teamId] of [[marked, true, team], [off, false, team], [maintained, true, team], [unmarked, true, team], [gone, true, deadTeam]] as const) {
			await prisma.server.create({ data: { ...agent, id: server, name: server, enabled, teamId } });
		}
		await prisma.publicStatusNode.create({ data: { publicId: `${id}-public`, serverId: maintained, displayName: "m", maintenance: true } });
		for (const server of [marked, off, maintained, gone]) {
			const ran = { serverId: server, state: "running", seenAt: new Date(Date.now() - 180_000) };
			await prisma.serverServiceWatch.createMany({ data: [{ ...ran, name: "maibot.service" }, { ...ran, name: "napcat.service" }] });
		}
	});
	afterAll(async () => {
		await prisma.server.deleteMany({ where: { teamId: { in: [team, deadTeam] } } });
		await prisma.team.deleteMany({ where: { id: { in: [team, deadTeam] } } });
	});
	beforeEach(() => mocks.runDirectServerCommand.mockReset());

	const marksOf = (serverId: string) => prisma.serverServiceWatch.findMany({ where: { serverId }, orderBy: { name: "asc" } });
	const readServers = () => mocks.runDirectServerCommand.mock.calls.map(([input]) => input.server.id).filter((serverId: string) => serverId.startsWith(id));

	it("reads only an enabled, live server with marks that is not in maintenance, naming only the marked services", async () => {
		mocks.runDirectServerCommand.mockResolvedValue({ ok: true, transport: "agent", result: { stdout: [unit("maibot.service", "failed", "failed"), unit("napcat.service", "active", "running")].join("\n"), stderr: "", exitCode: 0 } });
		const commands = await prisma.commandRequest.count();
		await checkWatchedServices(new AbortController().signal);
		expect(readServers()).toEqual([marked]);
		const [{ command }] = mocks.runDirectServerCommand.mock.calls.find(([input]) => input.server.id === marked)!;
		expect(command).toContain("-- 'maibot.service' 'napcat.service'");
		expect(await marksOf(marked)).toMatchObject([
			{ name: "maibot.service", state: "failed", downCount: 1, checkError: null },
			{ name: "napcat.service", state: "running", downCount: 0, checkError: null },
		]);
		await expect(prisma.commandRequest.count()).resolves.toBe(commands);
	});

	it("keeps what it knew when the server cannot be read, says why, and counts the next bad read as the second", async () => {
		mocks.runDirectServerCommand.mockResolvedValue({ ok: false, error: "The Agent did not answer" });
		await checkWatchedServices(new AbortController().signal);
		expect(await marksOf(marked)).toMatchObject([
			{ name: "maibot.service", state: "failed", downCount: 1, checkError: expect.stringContaining("The Agent did not answer") },
			{ name: "napcat.service", state: "running", downCount: 0 },
		]);
		// The checks run minutes apart.
		await prisma.serverServiceWatch.updateMany({ where: { serverId: marked, name: "maibot.service" }, data: { downSince: new Date(Date.now() - 180_000) } });
		mocks.runDirectServerCommand.mockResolvedValue({ ok: true, transport: "agent", result: { stdout: [unit("maibot.service", "failed", "failed"), unit("napcat.service", "active", "running")].join("\n"), stderr: "", exitCode: 0 } });
		await checkWatchedServices(new AbortController().signal);
		expect(await marksOf(marked)).toMatchObject([{ name: "maibot.service", downCount: 2, checkError: null }, { name: "napcat.service", downCount: 0 }]);
	});

	it("concludes nothing from an answer that lacks a marked service", async () => {
		mocks.runDirectServerCommand.mockResolvedValue({ ok: true, transport: "agent", result: { stdout: unit("napcat.service", "failed", "failed"), stderr: "", exitCode: 0 } });
		await checkWatchedServices(new AbortController().signal);
		expect(await marksOf(marked)).toMatchObject([{ name: "maibot.service", downCount: 2, checkError: expect.any(String) }, { name: "napcat.service", state: "running", downCount: 0 }]);
	});
});
