// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { probeAllStaleStorageNodes } from "@/lib/storage/health";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { getPublicStatus, getPublicStatusSummary } from "../platform";

const { probe } = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock("@/lib/storage/service-nodes", () => ({ checkStorageNodeHealth: probe }));
vi.mock("@/lib/storage/health", async (importOriginal) => ({
	...await importOriginal<typeof import("@/lib/storage/health")>(),
	scheduleStorageNodeHealthProbe: vi.fn(),
}));

/** The platform-wide totals this suite measures run in their own Vitest group (vitest.config.ts). */
describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("platform status over deleted customers", () => {
	const prefix = `status-${randomUUID()}`;
	const activeTeam = `${prefix}-active`;
	const deletedTeam = `${prefix}-deleted`;
	const activeNode = `${prefix}-active-node`;
	const deletedNode = `${prefix}-deleted-node`;
	const legacyNode = `${prefix}-legacy-node`;
	const activeServer = `${prefix}-active-server`;
	const fixtureIds = [activeNode, deletedNode, legacyNode];
	const checkedAt = new Date("2020-01-01T00:00:00Z");
	const server = { name: prefix, username: "fixture", host: "127.0.0.1", tags: [] };
	const storageCheck = async () => (await getPublicStatus()).checks.find((check) => check.id === "storage");

	beforeAll(async () => {
		assertDisposableTestDatabase();
		await prisma.team.createMany({ data: [
			{ id: activeTeam, name: prefix, slug: `live-${prefix}` },
			{ id: deletedTeam, name: prefix, slug: `deleted-${prefix}`, deletedAt: checkedAt },
		] });
		// One enabled live server, so the anonymous summary reflects storage rather than an empty inventory.
		await prisma.server.create({ data: { ...server, id: activeServer, teamId: activeTeam } });
		await prisma.storageNode.createMany({ data: [
			{ id: activeNode, name: prefix, driver: "LOCAL", basePath: "/unused-status-test", teamId: activeTeam, healthStatus: "HEALTHY", lastHealthCheckAt: checkedAt },
			{ id: deletedNode, name: prefix, driver: "LOCAL", basePath: "/unused-status-test", teamId: deletedTeam, healthStatus: "UNHEALTHY", lastHealthCheckAt: checkedAt },
			{ id: legacyNode, name: prefix, driver: "LOCAL", basePath: "/unused-status-test", healthStatus: "HEALTHY", lastHealthCheckAt: checkedAt },
		] });
	});
	beforeEach(async () => {
		probe.mockReset().mockResolvedValue({ healthStatus: "HEALTHY" });
		await prisma.storageNode.updateMany({ where: { id: { in: [activeNode, legacyNode] } }, data: { healthStatus: "HEALTHY" } });
	});
	afterAll(async () => {
		await prisma.storageNode.deleteMany({ where: { id: { in: fixtureIds } } });
		await prisma.server.deleteMany({ where: { id: activeServer } });
		await prisma.team.deleteMany({ where: { id: { in: [activeTeam, deletedTeam] } } });
		await prisma.$disconnect();
	});

	it("ignores retired failures in both the anonymous summary and the details", async () => {
		const storage = await storageCheck();
		expect(storage?.status).toBe("healthy");
		expect(storage?.message).toContain("0 unhealthy");
		const detail = await getPublicStatus();
		expect((await getPublicStatusSummary()).summary.overall).toBe(detail.summary.overall);
	});

	it.each(["active", "legacy"])("still warns about unhealthy %s storage", async (kind) => {
		await prisma.storageNode.update({ where: { id: kind === "active" ? activeNode : legacyNode }, data: { healthStatus: "UNHEALTHY" } });
		expect((await getPublicStatusSummary()).summary.overall).toBe("warning");
		const storage = await storageCheck();
		expect(storage?.status).toBe("warning");
		expect(storage?.message).toContain("1 unhealthy");
	});

	it("counts all live nodes and excludes enabled servers of a retired team", async () => {
		const serversBefore = (await getPublicStatus()).checks.find(check => check.id === "servers")?.params?.count;
		const rowsBefore = (await storageCheck())?.params?.total;
		await prisma.server.createMany({ data: [activeTeam, deletedTeam].map(teamId => ({ ...server, id: teamId, teamId })) });
		try {
			await prisma.storageNode.createMany({ data: Array.from({ length: 501 }, (_, index) => ({
				id: prefix + "-bulk-" + index, name: prefix, driver: "LOCAL" as const,
				basePath: "/fixture", teamId: activeTeam,
				healthStatus: index === 500 ? "UNHEALTHY" as const : "HEALTHY" as const,
				lastHealthCheckAt: index === 500 ? null : checkedAt,
			})) });
			const detail = await getPublicStatus();
			expect(detail.checks.find(check => check.id === "storage")).toMatchObject({
				status: "warning", params: { total: Number(rowsBefore) + 501, unhealthy: 1 },
			});
			expect(detail.checks.find(check => check.id === "servers")?.params?.count).toBe(Number(serversBefore) + 1);
			expect((await getPublicStatusSummary()).summary.overall).toBe("warning");
		} finally {
			await prisma.storageNode.deleteMany({ where: { id: { startsWith: prefix + "-bulk-" } } });
			await prisma.server.deleteMany({ where: { id: { in: [activeTeam, deletedTeam] } } });
		}
	});

	it("probes stale active and legacy storage without probing retired nodes", async () => {
		await probeAllStaleStorageNodes();
		expect(probe).toHaveBeenCalledWith(activeNode);
		expect(probe).toHaveBeenCalledWith(legacyNode);
		expect(probe).not.toHaveBeenCalledWith(deletedNode);
	});
});
