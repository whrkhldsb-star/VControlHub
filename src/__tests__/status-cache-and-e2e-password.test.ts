import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => {
	const fn = () => vi.fn();
	return {
		db: {
			$queryRaw: fn(), $executeRaw: fn(), $transaction: fn(),
			shareLink: { findFirst: fn(), findMany: fn(), findUniqueOrThrow: fn(), updateMany: fn(), deleteMany: fn() },
			shareAccessLog: { findMany: fn() }, team: { findFirst: fn() },
			alertRule: { findFirst: fn(), findUnique: fn() },
			alertIncident: { findMany: fn() },
			mediaItem: { findMany: fn(), createMany: fn(), updateMany: fn(), deleteMany: fn() },
			fileEntry: { findMany: fn() },
			ticket: { findFirst: fn() },
			server: { findMany: fn() },
			commandRequest: { findMany: fn() },
			backupRecord: { findFirst: fn(), findUnique: fn(), updateMany: fn(), deleteMany: fn() },
			user: { count: fn(), findMany: fn() },
			job: { count: fn() },
			notification: { deleteMany: fn() },
			storageNode: { findMany: fn() },
			userStorageAccess: { findMany: fn() },
			deploymentRollbackRun: { findMany: fn() },
		},
		audit: vi.fn(),
		guard: { session: null as unknown },
	};
});

const ROOT = path.resolve(__dirname, "../..");
const text = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

beforeEach(() => {
	vi.clearAllMocks();
	db.$transaction.mockImplementation(async (arg: unknown) => (typeof arg === "function" ? (arg as (tx: typeof db) => unknown)(db) : Promise.all(arg as unknown[])));
});

describe("S4-12 and S4-13: status cache and the E2E password", () => {
	it("lets a shared cache hold the anonymous status for seconds", () => {
		expect(text("src/app/api/status/route.ts")).toContain('{ maxAge: 15, staleWhileRevalidate: 30, visibility: "public" as const }');
	});

	it("writes no fixed E2E password into package.json", () => {
		const scripts = (JSON.parse(text("package.json")) as { scripts: Record<string, string> }).scripts;
		const e2e = Object.entries(scripts).filter(([, command]) => command.includes("E2E_PASS"));
		expect(e2e.length).toBeGreaterThan(0);
		for (const [, command] of e2e) {
			expect(command).not.toContain("VControlHub-E2E-2026");
			expect(command).toContain('E2E_PASS="${E2E_PASS:-$(node -p');
		}
	});
});
