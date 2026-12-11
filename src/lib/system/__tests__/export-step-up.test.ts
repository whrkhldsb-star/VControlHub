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
vi.mock("@/lib/auth/password", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/password")>()),
	verifyPassword: mocks.verifyPassword,
}));
vi.mock("@/lib/auth/session", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/session")>()),
	assertSessionCredentialBinding: mocks.bindingCheck,
}));

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});

/* ── S5-P2-7 ─────────────────────────────────────────────────────────────────────────────────────────── */

import { verifyExportStepUp } from "@/lib/system/export-step-up";
import { AuthError, RateLimitError } from "@/lib/errors";

describe("S5-P2-7: a full-secrets export takes the current password again", () => {
	const admin = { userId: `w4b-admin-${Date.now()}`, username: "root", roles: ["admin" as const], mustChangePassword: false, currentTeamId: null };

	it("checks the password of the signed-in account, refuses a stale or disabled one, and bounds the guesses", async () => {
		mocks.prisma.user.findUnique.mockResolvedValue({ passwordHash: "hash", sessionEpoch: 2, status: "ACTIVE" });
		mocks.verifyPassword.mockResolvedValueOnce(true);
		expect(await verifyExportStepUp(admin as never, "right")).toBe(true);
		expect(mocks.bindingCheck).toHaveBeenCalledWith(admin, expect.objectContaining({ passwordHash: "hash", sessionEpoch: 2 }));
		mocks.verifyPassword.mockResolvedValue(false);
		let refusal: unknown = null;
		for (let attempt = 0; attempt < 10 && !refusal; attempt++) {
			try {
				expect(await verifyExportStepUp(admin as never, "wrong")).toBe(false);
			} catch (error) {
				refusal = error;
			}
		}
		// Wrong guesses share the account's security-challenge budget: the export is no password oracle.
		expect(refusal).toBeInstanceOf(RateLimitError);
		mocks.prisma.user.findUnique.mockResolvedValue({ passwordHash: "hash", sessionEpoch: 2, status: "DISABLED" });
		await expect(verifyExportStepUp({ ...admin, userId: "other" } as never, "right")).rejects.toBeInstanceOf(AuthError);
	});
});
