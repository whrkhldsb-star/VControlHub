/**
 * OP3 (Wave B): the Shard 2 and Shard 5 (non-AI) UX polish items still open on e73eb0b43.
 *
 * Each block names the item it pins. The code under test runs for real; only what it reaches outside the process
 * (the database, the browser's fetch, the router, the Docker engine and its CLI) is stood in for. Items that were
 * already fixed on that commit keep the tests that came with their fix.
 */
import { createElement } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	csrfFetch: vi.fn(),
	push: vi.fn(),
	refresh: vi.fn(),
	requireApiPermission: vi.fn(),
	requireApiSession: vi.fn(),
	requirePagePermission: vi.fn(),
	writeAuditLog: vi.fn(),
	auditUserAction: vi.fn(),
	auditSystemAction: vi.fn(),
	assertUserInActorScope: vi.fn(),
	assertServerTeamAccess: vi.fn(),
	dockerRequest: vi.fn(),
	runFile: vi.fn(),
	recentRuns: vi.fn(),
	prisma: {
		$transaction: vi.fn(),
		$queryRaw: vi.fn(),
		user: { findUnique: vi.fn(), update: vi.fn() },
		playbook: { findMany: vi.fn(), findFirst: vi.fn() },
		commandTemplate: { count: vi.fn(), findMany: vi.fn(), createMany: vi.fn() },
		server: { findMany: vi.fn() },
		quickService: { findMany: vi.fn() },
	},
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma, isUniqueViolation: () => false }));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: mocks.csrfFetch }));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
import { ApiError } from "@/lib/http/api-client-error";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { en as loginEn } from "@/lib/i18n/dictionaries/login";
import { pending2faExpiresAt } from "@/lib/auth/session";
import { isExpiredChallengeError, Verify2faForm } from "@/app/login/verify-2fa/verify-2fa-form";

const admin = { userId: "admin1", username: "root", roles: ["admin"], mustChangePassword: false, currentTeamId: null, user: { id: "admin1" } };

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (db: typeof mocks.prisma) => unknown) => run(mocks.prisma));
	mocks.requireApiPermission.mockResolvedValue({ session: admin });
	mocks.requireApiSession.mockResolvedValue(admin);
	mocks.assertUserInActorScope.mockResolvedValue(undefined);
	mocks.recentRuns.mockResolvedValue({});
});

afterEach(() => {
	window.history.replaceState(null, "", "/");
});

/* ── S2-5: the two-factor step that ran out says so, with the way back in ──────────────────────────────── */

describe("S2-5: an expired second-factor challenge is shown as expired, with signing in again as the one action", () => {
	it("recognises the verification answer for a challenge that ran out", () => {
		expect(isExpiredChallengeError(new ApiError(401, { code: "PENDING_2FA_EXPIRED", message: "Session expired" }))).toBe(true);
		expect(isExpiredChallengeError(new ApiError(400, { code: "VALIDATION_FAILED", message: "Invalid code" }))).toBe(false);
		expect(isExpiredChallengeError(new TypeError("Failed to fetch"))).toBe(false);
	});

	it("reads no expiry from anything but a signed pending challenge", () => {
		for (const token of ["", "garbage", "a.b", "a.b.c"]) expect(pending2faExpiresAt(token)).toBeNull();
	});

	it("turns into the expired notice once the challenge's time is up, with the sign-in link focused", async () => {
		render(createElement(Verify2faForm, { nextPath: "/servers", expiresInMs: 0, loginHref: "/login?next=%2Fservers" }), { locale: "en" });
		const notice = await screen.findByTestId("verify-2fa-expired");
		expect(within(notice).getByText(loginEn["login.verify2faExpiredTitle"]!)).toBeInTheDocument();
		expect(within(notice).getByText(loginEn["login.verify2faExpiredBody"]!)).toBeInTheDocument();
		const again = screen.getByRole("link", { name: loginEn["login.verify2faSignInAgain"] });
		expect(again).toHaveAttribute("href", "/login?next=%2Fservers");
		expect(again).toHaveAttribute("data-variant", "primary");
		await waitFor(() => expect(again).toHaveFocus());
		// No code can pass any more: the boxes are gone, and no refusal is shown as if the code were wrong.
		expect(screen.queryAllByRole("textbox")).toHaveLength(0);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("keeps the code boxes while the challenge is still live", () => {
		render(createElement(Verify2faForm, { nextPath: "/", expiresInMs: 60_000 }), { locale: "en" });
		expect(screen.getAllByRole("textbox")).toHaveLength(6);
		expect(screen.queryByTestId("verify-2fa-expired")).not.toBeInTheDocument();
	});

	it("shows the expired notice when the server answers that the challenge ran out", async () => {
		mocks.csrfFetch.mockRejectedValueOnce(new ApiError(401, { code: "PENDING_2FA_EXPIRED", message: "Session expired, please log in again" }));
		render(createElement(Verify2faForm, { nextPath: "/", loginHref: "/login" }), { locale: "en" });
		const boxes = screen.getAllByRole("textbox");
		"123456".split("").forEach((digit, index) => fireEvent.change(boxes[index]!, { target: { value: digit } }));
		expect(await screen.findByTestId("verify-2fa-expired")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: loginEn["login.verify2faSignInAgain"] })).toHaveAttribute("href", "/login");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});
});
