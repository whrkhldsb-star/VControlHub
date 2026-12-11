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

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});

/* ── S2-P2-11 ────────────────────────────────────────────────────────────────────────────────────────── */

import { generateStrongPassword } from "@/lib/user/generate-password";

describe("S2-P2-11: a temporary password is generated, shown and copied, not typed blind", () => {
	const SPECIAL_CHARS = /[!@#$%^&*()_\-+=[\]{};:'",.<>/?\\|`~]/;

	it("generates passwords that pass any policy, without look-alike characters", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 200; i++) {
			const password = generateStrongPassword(i % 2 ? 24 : 8);
			seen.add(password);
			expect(password.length).toBeGreaterThanOrEqual(i % 2 ? 24 : 16);
			expect(password).toMatch(/[a-z]/);
			expect(password).toMatch(/[A-Z]/);
			expect(password).toMatch(/[0-9]/);
			expect(password).toMatch(SPECIAL_CHARS);
			expect(password).not.toMatch(/[lIO01]/);
		}
		expect(seen.size).toBe(200);
		expect(generateStrongPassword(500)).toHaveLength(128);
	});
});
