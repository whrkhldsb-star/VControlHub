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
import { updateUserSchema, USER_PATCH_ACTIONS } from "@/lib/user/schema";

beforeEach(() => {
	vi.resetAllMocks();
	db.$transaction.mockImplementation(async (work: (tx: typeof db) => unknown) => work(db));
});

describe("S2-P1-4 · an administrator can reset a locked-out account's two-factor", () => {
	it("accepts reset_2fa without a password, alongside the existing actions", () => {
		expect(USER_PATCH_ACTIONS).toContain("reset_2fa");
		expect(updateUserSchema.safeParse({ userId: "u_1", action: "reset_2fa" }).success).toBe(true);
		expect(updateUserSchema.safeParse({ userId: "u_1", action: "reset_password" }).success).toBe(false);
		expect(updateUserSchema.safeParse({ userId: "u_1", action: "reset_everything" }).success).toBe(false);
	});
});
