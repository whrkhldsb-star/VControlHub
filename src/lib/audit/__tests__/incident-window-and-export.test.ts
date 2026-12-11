import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	csrfFetch: vi.fn(),
	push: vi.fn(),
	verifyPassword: vi.fn(),
	bindingCheck: vi.fn(),
	prisma: {
		$transaction: vi.fn(),
		auditLog: { findMany: vi.fn(), count: vi.fn(), groupBy: vi.fn() },
		commandTemplate: { count: vi.fn(), findMany: vi.fn(), createMany: vi.fn() },
		commandRequest: { findMany: vi.fn() },
		user: { findUnique: vi.fn() },
		setting: { findMany: vi.fn(), findUnique: vi.fn() },
	},
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("next/navigation", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/navigation")>()),
	useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/dashboard",
}));
vi.mock("@/lib/auth/session", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/session")>()),
	assertSessionCredentialBinding: mocks.bindingCheck,
}));

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});
import { AUDIT_DETAIL_SEARCH_KEYS, AUDIT_EXPORT_MAX_ROWS, HIGH_RISK_AUDIT_ACTIONS, listAuditLogs, prepareAuditExport } from "@/lib/audit/service";
import { AUDIT_EXPORT_MAX_ROWS as AUDIT_EXPORT_CAP_FOR_PAGES, auditFilterQuerySchema } from "@/lib/audit/filters";

const auditRow = (id: string) => ({
	id, actorType: "USER", actorId: "user_1", action: "server.delete", severity: "WARNING",
	detail: { serverId: "srv_1", ip: "203.0.113.7" }, createdAt: new Date("2026-12-01T10:00:00Z"), actor: { username: "admin", displayName: "Admin" },
});

describe("S5-P2-4: the audit log narrows to an incident and exports it without holding it all", () => {
	it("bounds the list by time and actor, and searches the details an incident starts from", async () => {
		mocks.prisma.auditLog.findMany.mockResolvedValue([]);
		mocks.prisma.auditLog.count.mockResolvedValue(0);
		const from = new Date("2026-12-01T00:00:00Z");
		const to = new Date("2026-12-02T00:00:00Z");
		await listAuditLogs({ from, to, actorId: "user_9", search: "203.0.113.7" });
		const { where } = mocks.prisma.auditLog.findMany.mock.calls[0]![0];
		expect(where.AND).toEqual(expect.arrayContaining([{ actorId: "user_9" }, { createdAt: { gte: from, lte: to } }]));
		const search = (where.AND as Array<{ OR?: unknown[] }>).find((clause) => clause.OR)!.OR!;
		for (const key of ["ip", "serverName", "fileName", "relativePath", "containerName"]) {
			expect(AUDIT_DETAIL_SEARCH_KEYS).toContain(key);
			expect(search).toContainEqual({ detail: { path: [key], string_contains: "203.0.113.7", mode: "insensitive" } });
		}
	});

	it("reads the window from the query string as instants, and rejects a date it cannot read", () => {
		const parsed = auditFilterQuerySchema.parse({ from: "2026-12-01T08:00:00.000Z", actorId: "user_1" });
		expect(parsed.from).toEqual(new Date("2026-12-01T08:00:00.000Z"));
		expect(auditFilterQuerySchema.safeParse({ to: "yesterday-ish" }).success).toBe(false);
		// The page names the cap from the same constant the service enforces.
		expect(AUDIT_EXPORT_CAP_FOR_PAGES).toBe(AUDIT_EXPORT_MAX_ROWS);
	});

	it("counts a full export as high-risk, and finds it under the export filter too", async () => {
		expect(HIGH_RISK_AUDIT_ACTIONS).toContain("system.export.full");
		mocks.prisma.auditLog.findMany.mockResolvedValue([]);
		mocks.prisma.auditLog.count.mockResolvedValue(0);
		await listAuditLogs({ action: "system.export" });
		expect(mocks.prisma.auditLog.findMany.mock.calls[0]![0].where).toEqual({ OR: [{ action: "system.export" }, { action: { startsWith: "system.export." } }] });
	});

	it("takes the snapshot as ids only, then reads each batch of entries when the response asks for it", async () => {
		const keys = Array.from({ length: 2_500 }, (_, i) => ({ id: `a${String(2_500 - i).padStart(5, "0")}`, createdAt: new Date("2026-12-01T10:00:00Z") }));
		mocks.prisma.auditLog.findMany.mockResolvedValueOnce(keys);
		const result = await prepareAuditExport({ session: { userId: "admin", roles: ["admin"], currentTeamId: null } });
		expect(result).toMatchObject({ truncated: false, count: 2_500 });
		expect(mocks.prisma.auditLog.findMany).toHaveBeenCalledTimes(1);
		expect(mocks.prisma.auditLog.findMany.mock.calls[0]![0]).toMatchObject({ select: { id: true, createdAt: true } });
		expect(mocks.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "RepeatableRead" }));

		mocks.prisma.auditLog.findMany.mockImplementation(async ({ where }: { where: { AND: Array<{ id?: { in: string[] } }> } }) => where.AND[1]!.id!.in.map(auditRow));
		const sizes: number[] = [];
		const seen = new Set<string>();
		for await (const batch of result.batches) {
			sizes.push(batch.length);
			for (const entry of batch) seen.add(entry.id);
			// One batch of details at a time: the next is read only when the stream asks for it.
			expect(mocks.prisma.auditLog.findMany).toHaveBeenCalledTimes(1 + sizes.length);
		}
		expect(sizes).toEqual([1_000, 1_000, 500]);
		expect(seen.size).toBe(2_500);
		const batchQuery = mocks.prisma.auditLog.findMany.mock.calls[1]![0];
		expect(batchQuery).toMatchObject({ include: { actor: { select: { username: true, displayName: true } } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
		expect(batchQuery.where.AND[1].id.in[0]).toBe("a02500");
	});
});
