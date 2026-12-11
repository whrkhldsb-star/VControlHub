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
vi.mock("@/lib/auth/session", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/session")>()),
	assertSessionCredentialBinding: mocks.bindingCheck,
}));
import { SnippetList } from "@/app/snippets/snippet-list-client";
import { canMutateSnippet, snippetCanManageAll } from "@/lib/snippet/permissions";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});

/* ── S5-P2-2 / S5-P2-3 ───────────────────────────────────────────────────────────────────────────────── */

describe("S5-P2-2: snippets offer Edit and Delete only where the server allows them", () => {
	it("lets the author and a platform administrator change a snippet, nobody else", () => {
		expect(canMutateSnippet("u_1", { userId: "u_1" })).toBe(true);
		expect(canMutateSnippet("u_2", { userId: "u_1" })).toBe(false);
		expect(canMutateSnippet(null, { userId: "u_1" })).toBe(false);
		expect(canMutateSnippet("u_2", { userId: "u_1", canManageAll: true })).toBe(true);
		// role:manage is a platform permission: a direct grant to an operator does not make one.
		expect(snippetCanManageAll({ roles: ["operator"], permissions: ["snippet:manage", "role:manage"] })).toBe(false);
		expect(snippetCanManageAll({ roles: ["admin"] })).toBe(true);
	});

	const rows = [
		{ id: "own", title: "Mine", content: "uptime", language: "bash", description: null, tags: [], isPrivate: false, canEdit: true },
		{ id: "shared", title: "Theirs", content: "df -h", language: "bash", description: null, tags: [], isPrivate: false, canEdit: false },
	];

	it("shows a shared snippet of another author as read only, without Edit and Delete", () => {
		render(createElement(SnippetList, { snippets: rows }), { locale: "en" });
		const own = screen.getByText("Mine").closest("[data-card]") as HTMLElement;
		const shared = screen.getByText("Theirs").closest("[data-card]") as HTMLElement;
		expect(within(own).getByRole("button", { name: "Edit" })).toBeInTheDocument();
		expect(within(shared).queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
		expect(within(shared).queryByRole("button", { name: /Delete/ })).not.toBeInTheDocument();
		expect(within(shared).getByText("Read only")).toHaveAttribute("title", expect.stringContaining("Only its author"));
	});

	it("starts a new snippet for the system the list is filtered to", async () => {
		const user = userEvent.setup();
		render(createElement(SnippetList, { snippets: rows, osDialect: "WINDOWS", header: { title: "Snippets" } }), { locale: "en" });
		await user.click(screen.getByRole("button", { name: "New snippet" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByLabelText("Operating system")).toHaveValue("WINDOWS");
	});
});

describe("S5-P2-3: the snippet editor asks before it drops what was typed", () => {
	it("asks on Cancel once something changed, and closes at once when nothing did", async () => {
		const user = userEvent.setup();
		mocks.csrfFetch.mockResolvedValue({ snippet: { ...{ id: "own", title: "Mine", content: "uptime", language: "bash", description: null, tags: [], isPrivate: false } } });
		render(createElement(SnippetList, { snippets: [{ id: "own", title: "Mine", content: "uptime", language: "bash", description: null, tags: [], isPrivate: false, canEdit: true }] }), { locale: "en" });
		await user.click(screen.getByRole("button", { name: "Edit" }));
		let dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

		await user.click(screen.getByRole("button", { name: "Edit" }));
		dialog = await screen.findByRole("dialog");
		await user.type(within(dialog).getByLabelText("Content"), " -p");
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		// The editor stays, with the question over it.
		const question = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
		await user.click(within(question).getByRole("button", { name: "Keep editing" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard unsaved changes?" })).not.toBeInTheDocument());
		expect(screen.getByLabelText("Content")).toHaveValue("uptime -p");
		expect(mocks.csrfFetch).not.toHaveBeenCalledWith("/api/snippets", expect.objectContaining({ method: "PATCH" }));
	});
});
