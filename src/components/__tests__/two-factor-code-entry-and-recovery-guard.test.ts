/**
 * OP3 (Wave B): the Shard 2 and Shard 5 (non-AI) UX polish items still open on e73eb0b43.
 *
 * Each block names the item it pins. The code under test runs for real; only what it reaches outside the process
 * (the database, the browser's fetch, the router, the Docker engine and its CLI) is stood in for. Items that were
 * already fixed on that commit keep the tests that came with their fix.
 */
import { createElement } from "react";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: mocks.csrfFetch }));
vi.mock("next/navigation", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/navigation")>()),
	useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: mocks.refresh }),
	usePathname: () => "/users",
}));
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { en as authEn } from "@/lib/i18n/dictionaries/auth";
import { normalizeSecondFactorInput, TwoFactorSettings } from "@/components/two-factor-settings";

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

/* ── S2-6 / S2-7: second-factor codes as pasted, and recovery codes not lost by a click ────────────────── */

describe("S2-6: an authenticator code pasted with a space or a dash still counts", () => {
	it("keeps the six digits of a pasted code and leaves a recovery code as typed", () => {
		expect(normalizeSecondFactorInput("123 456")).toBe("123456");
		expect(normalizeSecondFactorInput("123-456")).toBe("123456");
		expect(normalizeSecondFactorInput(" 12 34 ")).toBe("1234");
		expect(normalizeSecondFactorInput("ABCD-EFGH-JKLM")).toBe("ABCD-EFGH-JKLM");
		// A twelve-digit recovery code is not cut to six.
		expect(normalizeSecondFactorInput("2345 6789 2345")).toBe("2345 6789 2345");
	});
});

describe("S2-7: newly generated recovery codes are guarded until the person says they kept them", () => {
	const codes = ["ABCD-EFGH-JKLM", "MNPR-STUV-WXYZ"];

	async function showCodes() {
		const user = userEvent.setup();
		mocks.csrfFetch.mockResolvedValueOnce({ success: true, recoveryCodes: codes });
		render(createElement(TwoFactorSettings, { enabled: true }), { locale: "en" });
		await user.click(screen.getByRole("button", { name: authEn["auth.2fa-regenerate-recovery-codes"] }));
		// Pasted as the authenticator shows it (S2-6): the button waits for six digits, and gets them.
		await user.click(screen.getByLabelText(authEn["auth.2fa-code-or-recovery-label"]!));
		await user.paste("123 456");
		await user.click(screen.getByRole("button", { name: authEn["auth.2fa-regenerate-recovery-codes"] }));
		await screen.findByText(codes[0]!);
		expect(mocks.csrfFetch).toHaveBeenCalledWith("/api/auth/2fa/recovery-codes", expect.objectContaining({ body: JSON.stringify({ code: "123456" }) }));
		return user;
	}

	const leaving = () => {
		const event = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(event);
		return event.defaultPrevented;
	};

	it("asks before the page is left and keeps the codes until the acknowledgement is ticked", async () => {
		const user = await showCodes();
		const done = screen.getByRole("button", { name: authEn["auth.2fa-recovery-done"] });
		expect(done).toBeDisabled();
		expect(leaving()).toBe(true);

		// A link inside the console asks with the codes' own words, and staying keeps them.
		const link = document.createElement("a");
		link.href = "/dashboard";
		link.textContent = "Dashboard";
		document.body.appendChild(link);
		try {
			await user.click(link);
			const dialog = await screen.findByRole("dialog", { name: authEn["auth.2fa-recovery-leave-title"] });
			expect(within(dialog).getByText(authEn["auth.2fa-recovery-leave-description"]!)).toBeInTheDocument();
			expect(mocks.push).not.toHaveBeenCalled();
			await user.click(within(dialog).getByRole("button", { name: authEn["auth.2fa-recovery-leave-stay"] }));
			expect(screen.getByText(codes[1]!)).toBeInTheDocument();
		} finally {
			link.remove();
		}

		await user.click(screen.getByRole("checkbox", { name: authEn["auth.2fa-recovery-saved"] }));
		expect(done).toBeEnabled();
		expect(leaving()).toBe(false);
		await user.click(done);
		expect(screen.queryByText(codes[0]!)).not.toBeInTheDocument();
	});
});
