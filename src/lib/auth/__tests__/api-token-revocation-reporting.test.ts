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

import type { SessionPayload } from "@/lib/auth/session";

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

vi.mock("@/lib/db", () => ({ prisma: db, isUniqueViolation: () => false }));
vi.mock("@/lib/crypto/service", () => ({ encrypt: (value: string) => `sealed:${value}`, decrypt: (value: string) => value.replace(/^sealed:/, "") }));
vi.mock("@/lib/auth/session", async (original) => ({
	...await original<typeof import("@/lib/auth/session")>(),
	assertSessionCredentialBinding: vi.fn(),
	captureSessionCredentialBinding: vi.fn(() => ({ passwordFingerprint: "bound", sessionEpoch: 5 })),
}));
import { bumpUserSessionEpoch, revokeUserApiTokens } from "@/lib/auth/session";
import { applyTwoFactorCredentials } from "@/lib/auth/two-factor-settings";
const session = { userId: "u_admin", username: "admin", roles: ["admin"], currentTeamId: "team_1" } as unknown as SessionPayload;

beforeEach(() => {
	vi.resetAllMocks();
	db.$transaction.mockImplementation(async (work: (tx: typeof db) => unknown) => work(db));
});

describe("S5-P1-1 · API tokens are not revoked without a word", () => {
	const verified = { passwordHash: "hash", sessionEpoch: 4, twoFactorEnabled: true, twoFactorSecret: "sealed" };

	it("regenerating recovery codes leaves the account's API tokens alone", async () => {
		db.user.updateMany.mockResolvedValue({ count: 1 });
		const outcome = await applyTwoFactorCredentials(session, verified, { twoFactorRecoveryCodes: ["h1"] }, db as never, { revokeApiTokens: false });
		expect(outcome.revokedApiTokens).toBe(0);
		expect(db.apiToken.updateMany).not.toHaveBeenCalled();
		// Other sessions are still retired with the change.
		expect(db.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ sessionEpoch: { increment: 1 } }) }));
	});

	it("turning the second factor off revokes them and says how many", async () => {
		db.user.updateMany.mockResolvedValue({ count: 1 });
		db.apiToken.updateMany.mockResolvedValue({ count: 3 });
		const outcome = await applyTwoFactorCredentials(session, verified, { twoFactorEnabled: false, twoFactorSecret: null }, db as never);
		expect(outcome.revokedApiTokens).toBe(3);
		expect(db.apiToken.updateMany).toHaveBeenCalledWith({ where: { createdBy: "u_admin", revokedAt: null }, data: { revokedAt: expect.any(Date) } });
	});

	it("signing out everywhere reports the number of tokens it revoked", async () => {
		db.apiToken.updateMany.mockResolvedValue({ count: 2 });
		await expect(bumpUserSessionEpoch("u_admin")).resolves.toEqual({ revokedApiTokens: 2 });
		expect(db.user.update).toHaveBeenCalledWith({ where: { id: "u_admin" }, data: { sessionEpoch: { increment: 1 } } });
		// A driver that reports no count is not a crash.
		db.apiToken.updateMany.mockResolvedValue(undefined);
		await expect(revokeUserApiTokens(db as never, "u_admin")).resolves.toBe(0);
	});
});
