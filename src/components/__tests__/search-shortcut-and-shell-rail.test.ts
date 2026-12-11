/**
 * Fable UX audit, Wave 4B: the command palette, snippets and templates, the audit log, identity templates and
 * members, the full-secrets export, sign-in lockouts, the permission editor, the users page and the shell.
 *
 * Each block names the finding it pins. The code under test runs for real; only what it reaches outside the
 * process (the database, the browser's fetch, the router) is stood in for. Route-level behaviour is pinned beside
 * each route as well (search, snippets, command templates, audit, system export, users, docker containers), and
 * the SSH gateway's in fable-w4b-ssh-gateway.test.ts.
 */
import { createElement, type ComponentProps } from "react";
import { act, screen, waitFor } from "@testing-library/react";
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

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: mocks.csrfFetch }));
vi.mock("next/navigation", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/navigation")>()),
	useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/dashboard",
}));
vi.mock("@/lib/auth/password", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/password")>()),
	verifyPassword: mocks.verifyPassword,
}));
vi.mock("@/lib/auth/session", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/session")>()),
	assertSessionCredentialBinding: mocks.bindingCheck,
}));
// Shell chrome the topbar and sidebar mount around what is tested here.
vi.mock("@/components/notification-bell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/theme-toggle", () => ({ ThemeToggle: () => null }));
vi.mock("@/components/language-toggle", () => ({ LanguageToggle: () => null }));
vi.mock("@/components/customer-switcher", () => ({ CustomerSwitcher: () => null }));
vi.mock("@/components/sign-out-button", () => ({ SignOutButton: () => null }));
vi.mock("@/components/change-password-modal", () => ({ ChangePasswordModal: () => null }));
import { GlobalSearch, isPaletteShortcutSuppressed, PALETTE_SHORTCUT_IGNORE_SELECTOR } from "@/components/global-search";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});

/* ── S5-P2-1 ─────────────────────────────────────────────────────────────────────────────────────────── */

describe("S5-P2-1: Ctrl/Cmd+K belongs to the terminal, the editor and the remote desktop", () => {
	it("leaves the key to a terminal, an editor, a remote desktop or a marked region, not to a form field", () => {
		const host = document.createElement("div");
		host.innerHTML = [
			`<div class="xterm"><textarea class="xterm-helper-textarea" id="term"></textarea></div>`,
			`<div class="cm-editor"><div contenteditable="true" id="cm"></div></div>`,
			`<div class="monaco-editor"><textarea id="monaco"></textarea></div>`,
			`<div data-rdp-panel=""><canvas id="rdp" tabindex="0"></canvas></div>`,
			`<section data-shortcuts-ignore=""><button id="ignored"></button></section>`,
			`<input id="field" />`,
		].join("");
		document.body.appendChild(host);
		try {
			for (const id of ["term", "cm", "monaco", "rdp", "ignored"]) expect(isPaletteShortcutSuppressed(document.getElementById(id)), id).toBe(true);
			expect(isPaletteShortcutSuppressed(document.getElementById("field"))).toBe(false);
			expect(isPaletteShortcutSuppressed(document.body)).toBe(false);
			expect(isPaletteShortcutSuppressed(null)).toBe(false);
			expect(PALETTE_SHORTCUT_IGNORE_SELECTOR).toContain("[data-rdp-panel]");
		} finally {
			host.remove();
		}
	});

	it("does not open over a focused terminal, and still opens from anywhere else", async () => {
		render(createElement(GlobalSearch));
		const terminal = document.createElement("div");
		terminal.className = "xterm";
		const helper = document.createElement("textarea");
		terminal.appendChild(helper);
		document.body.appendChild(terminal);
		try {
			const fromTerminal = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
			act(() => { helper.dispatchEvent(fromTerminal); });
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
			// The shell gets its Ctrl+K: nothing prevented it.
			expect(fromTerminal.defaultPrevented).toBe(false);

			act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true })); });
			expect(await screen.findByRole("dialog")).toBeInTheDocument();
		} finally {
			terminal.remove();
		}
	});

	it("names the server's results in the page's language and keeps two same-named playbooks apart", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ results: [
			{ id: "playbook:pb_1", label: "Nightly", href: "/playbooks", category: "playbook" },
			{ id: "playbook:pb_2", label: "Nightly", href: "/playbooks", category: "playbook" },
			{ id: "server:srv_1", label: "web-01", href: "/servers?query=web-01", category: "server" },
			{ id: "quick-service:halo", label: "Halo Blog", href: "/quick-services?q=halo", category: "quick-service" },
		] }), { status: 200, headers: { "content-type": "application/json" } })));
		const user = userEvent.setup();
		render(createElement(GlobalSearch), { locale: "en" });
		act(() => window.dispatchEvent(new Event("vcontrolhub:open-global-search")));
		await user.type(await screen.findByRole("combobox"), "nightly web");
		const nightly = await screen.findAllByRole("option", { name: /Nightly/ });
		// Keyed by their ids: both are listed (the same href and name used to give one key for the two).
		expect(nightly).toHaveLength(2);
		expect(nightly[0]).toHaveTextContent("Playbook");
		expect(screen.getByRole("option", { name: /web-01/ })).toHaveTextContent("Server");
		expect(screen.getByRole("option", { name: /Halo Blog/ })).toHaveTextContent("Quick service");
		expect(screen.queryByText("quick-service")).not.toBeInTheDocument();
	});
});

/* ── Shell polish ────────────────────────────────────────────────────────────────────────────────────── */

import { AppSidebar } from "@/components/app-sidebar";
import { AppTopbar } from "@/components/app-topbar";
import { SessionGateProvider } from "@/lib/auth/session-context";
import { gateFromRoles } from "@/lib/auth/session-gate";

describe("Shell polish: the collapsed rail keeps quick services, and the active customer stays in view", () => {
	it("keeps the running quick services in the collapsed rail, named on hover", () => {
		document.documentElement.dataset.sidebar = "collapsed";
		try {
			render(createElement(AppSidebar, { username: "root", quickServices: [{ slug: "halo", name: "Halo Blog", icon: "H", path: "https://apps.example.com:8090/" }] }), { locale: "en" });
			const link = screen.getByRole("link", { name: "Halo Blog (opens in a new tab)" });
			expect(link).toHaveAttribute("href", "https://apps.example.com:8090/");
			expect(link).toHaveAttribute("target", "_blank");
		} finally {
			delete document.documentElement.dataset.sidebar;
		}
	});

	const topbar = (roles: Array<"admin">, permissions?: string[]) => createElement(
		SessionGateProvider,
		// The child is passed as createElement's third argument.
		{ value: gateFromRoles(roles, permissions as never, null) } as ComponentProps<typeof SessionGateProvider>,
		createElement(AppTopbar, { appName: "VControlHub" }),
	);

	it("names the active customer in the top bar on a phone and beside a collapsed rail", async () => {
		mocks.csrfFetch.mockResolvedValue({ teams: [{ id: "team_1", name: "Acme" }], currentTeamId: "team_1" });
		const view = render(topbar(["admin"]), { locale: "en" });
		const pill = await screen.findByTestId("topbar-customer-scope");
		expect(pill).toHaveAccessibleName("Current customer: Acme");
		expect(pill).toHaveClass("lg:hidden");
		view.unmount();

		document.documentElement.dataset.sidebar = "collapsed";
		try {
			mocks.csrfFetch.mockResolvedValue({ teams: [{ id: "team_1", name: "Acme" }], currentTeamId: null });
			render(topbar(["admin"]), { locale: "en" });
			await waitFor(() => expect(screen.getByTestId("topbar-customer-scope")).toHaveTextContent("All customers"));
			expect(screen.getByTestId("topbar-customer-scope")).not.toHaveClass("lg:hidden");
		} finally {
			delete document.documentElement.dataset.sidebar;
		}
	});

	it("asks nothing for an account that cannot read customers", () => {
		render(topbar([], ["server:read"]), { locale: "en" });
		expect(mocks.csrfFetch).not.toHaveBeenCalled();
		expect(screen.queryByTestId("topbar-customer-scope")).not.toBeInTheDocument();
	});
});
