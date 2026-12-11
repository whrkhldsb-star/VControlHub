/**
 * Fable UX audit · Wave 1B regressions (Shard 2 + Shard 5 P1 findings).
 *
 * The service- and helper-level halves of the fixes live here. Their route and
 * component halves are next to the code they exercise:
 *   src/app/api/{users,docker,system/import,quick-services,auth}/**\/__tests__
 *   src/app/{servers,docker,settings,customers,quick-services,users}/__tests__
 *   src/components/__tests__/{customer-switcher,ssh-terminal-manager}.test.tsx
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => {
	const db = {
		$transaction: vi.fn(),
		server: { update: vi.fn() },
		storageNode: { updateMany: vi.fn() },
		setting: { create: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn() },
		quickService: { findFirst: vi.fn() },
		user: { update: vi.fn(), updateMany: vi.fn() },
		apiToken: { updateMany: vi.fn(), count: vi.fn() },
	};
	return {
		db,
		ssh: { execRemoteCommand: vi.fn() },
		audit: { auditUserAction: vi.fn(), auditSystemAction: vi.fn() },
		ownerSession: vi.fn(),
		profile: { findServerProfileForSession: vi.fn() },
	};
});
import { importOptionsSchema } from "@/lib/system/config-schema";
import { safeImportFailureReason } from "@/lib/system/import-failure";
import { ValidationError } from "@/lib/errors";

beforeEach(() => {
	vi.resetAllMocks();
	db.$transaction.mockImplementation(async (work: (tx: typeof db) => unknown) => work(db));
});

describe("S5-P1-3 · a config import is safe by default and says why it failed", () => {
	it("does not overwrite existing records unless the caller asks for it", () => {
		expect(importOptionsSchema.parse({})).toMatchObject({ overwriteExisting: false, dryRun: false });
		expect(importOptionsSchema.parse({ overwriteExisting: true }).overwriteExisting).toBe(true);
	});

	it("passes on a typed error's sentence and nothing from a database error", () => {
		expect(safeImportFailureReason(new ValidationError("Customers referenced by the file do not exist: team_x"))).toBe("Customers referenced by the file do not exist: team_x");
		expect(safeImportFailureReason(new Error('duplicate key value violates unique constraint "users_username_key"'))).toBeUndefined();
		expect(safeImportFailureReason(Object.assign(new Error("Invalid `prisma.user.create()` invocation"), { code: "P2002" }))).toBeUndefined();
		expect(safeImportFailureReason("boom")).toBeUndefined();
		expect(safeImportFailureReason(new ValidationError("x".repeat(900)))).toHaveLength(500);
	});
});
