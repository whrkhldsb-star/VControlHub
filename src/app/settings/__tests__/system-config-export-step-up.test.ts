/**
 * Fable UX audit, Wave 4B: the command palette, snippets and templates, the audit log, identity templates and
 * members, the full-secrets export, sign-in lockouts, the permission editor, the users page and the shell.
 *
 * Each block names the finding it pins. The code under test runs for real; only what it reaches outside the
 * process (the database, the browser's fetch, the router) is stood in for. Route-level behaviour is pinned beside
 * each route as well (search, snippets, command templates, audit, system export, users, docker containers), and
 * the SSH gateway's in fable-w4b-ssh-gateway.test.ts.
 */
import { createElement } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: mocks.csrfFetch }));
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});
import { SystemConfigSection } from "@/app/settings/system-config-section";

describe("S5-P2-7: a full-secrets export takes the current password again", () => {
	it("asks for the password before a full export and sends it in a POST, never as a link", async () => {
		const user = userEvent.setup();
		mocks.csrfFetch.mockImplementation(async () => new Response(JSON.stringify({ error: "The current password is incorrect. Nothing was exported." }), { status: 403, headers: { "content-type": "application/json" } }));
		render(createElement(SystemConfigSection, { isPlatformAdmin: true }), { locale: "en" });
		await user.click(screen.getByLabelText(/Full \(includes secrets\)/));
		await user.click(screen.getByRole("button", { name: "Download config snapshot" }));
		const dialog = await screen.findByRole("dialog", { name: "Confirm the full export" });
		expect(mocks.csrfFetch).not.toHaveBeenCalled();
		await user.type(within(dialog).getByLabelText("Current password"), "not-it");
		await user.click(within(dialog).getByRole("button", { name: "Verify and export" }));
		await waitFor(() => expect(mocks.csrfFetch).toHaveBeenCalledWith("/api/system/export", expect.objectContaining({ method: "POST", raw: true })));
		const [, init] = mocks.csrfFetch.mock.calls[0]!;
		expect(JSON.parse(String((init as { body: string }).body))).toEqual({ mode: "full", scope: "team", currentPassword: "not-it" });
		// A refusal stays in the dialog, where the password is corrected.
		expect(await within(dialog).findByText("The current password is incorrect. Nothing was exported.")).toBeInTheDocument();
		expect(mocks.csrfFetch.mock.calls.some(([url]) => String(url).includes("mode=full"))).toBe(false);
	});

	it("says the import's size limit in megabytes", async () => {
		const user = userEvent.setup();
		render(createElement(SystemConfigSection, { isPlatformAdmin: true }), { locale: "en" });
		const big = new File(["x"], "huge.json", { type: "application/json" });
		Object.defineProperty(big, "size", { value: 64 * 1024 * 1024 });
		await user.upload(screen.getByLabelText("Select .vch.json file"), big);
		expect(await screen.findByText(/larger than 32\.0 MB/)).toBeInTheDocument();
	});
});
