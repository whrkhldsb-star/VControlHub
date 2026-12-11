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

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});

/* ── S5-P2-8 ─────────────────────────────────────────────────────────────────────────────────────────── */

import { accountWideLockedUntilAsync, clearAccountLoginLockoutsAsync, isAccountLockedAsync, recordLoginFailureAsync } from "@/lib/rate-limit";

describe("S5-P2-8: an administrator can lift a sign-in lockout", () => {
	beforeEach(() => {
		mocks.prisma.setting.findMany.mockResolvedValue([]);
		mocks.prisma.setting.findUnique.mockResolvedValue(null);
	});

	it("lifts the account-wide lockout at once, and an address's own when it is next read", async () => {
		const name = `w4b-locked-${Date.now()}`;
		// The owner mistyped from their own address until it was locked…
		let own = await recordLoginFailureAsync(name, "192.0.2.10");
		for (let i = 0; i < 20 && own.scope !== "client"; i++) own = await recordLoginFailureAsync(name, "192.0.2.10");
		expect(own.scope).toBe("client");
		// …and guesses from many addresses locked the account for everyone.
		let wide = own;
		for (let i = 0; i < 200 && wide.scope !== "account"; i++) wide = await recordLoginFailureAsync(name, `198.51.100.${i % 250}`);
		expect(wide.scope).toBe("account");
		expect(await isAccountLockedAsync(name, "203.0.113.5")).toMatchObject({ locked: true, scope: "account" });
		expect(await accountWideLockedUntilAsync(name)).toBeGreaterThan(Date.now());

		await clearAccountLoginLockoutsAsync(name);

		expect(await accountWideLockedUntilAsync(name)).toBeNull();
		expect(await isAccountLockedAsync(name, "203.0.113.5")).toMatchObject({ locked: false });
		// The owner's own address is free again too, though the store cannot list it.
		expect(await isAccountLockedAsync(name, "192.0.2.10")).toMatchObject({ locked: false });
		// Failures after the unlock count from the start.
		expect(await recordLoginFailureAsync(name, "192.0.2.10")).toMatchObject({ locked: false, failCount: 1 });
	});
});
