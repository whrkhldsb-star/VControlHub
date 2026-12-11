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
vi.mock("next/navigation", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/navigation")>()),
	useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/dashboard",
}));
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});

/* ── S5-P2-6 ─────────────────────────────────────────────────────────────────────────────────────────── */

import { IdentityTemplatesSection, identityDraftDirty, toggleGroupPermissions } from "@/app/customers/identity-templates-section";
import { CustomerMembersDialog } from "@/app/customers/customer-members-dialog";

describe("S5-P2-6: identity template and member role changes are deliberate", () => {
	const templates = [
		{ id: "identity:operator", name: "operator", description: null, permissions: ["server:read", "server:ssh"], isBuiltin: true, _count: { members: 0 } },
		{ id: "tpl_custom", name: "Night shift", description: null, permissions: ["server:read"], isBuiltin: false, _count: { members: 3 } },
	];

	it("ticks a whole group, and clears it when every permission in it is ticked", () => {
		expect(toggleGroupPermissions(["server:read"], ["server:read", "server:ssh"])).toEqual(["server:read", "server:ssh"]);
		expect(toggleGroupPermissions(["server:read", "server:ssh", "file:read"], ["server:read", "server:ssh"])).toEqual(["file:read"]);
		const base = { id: "t", name: "A", description: "", permissions: ["b", "a"], readOnly: false, members: 1 };
		expect(identityDraftDirty({ ...base, permissions: ["a", "b"] }, base)).toBe(false);
		expect(identityDraftDirty({ ...base, name: "B" }, base)).toBe(true);
		expect(identityDraftDirty({ ...base, readOnly: true, name: "B" }, { ...base, readOnly: true })).toBe(false);
	});

	it("says how many accounts a saved change reaches and asks before applying it", async () => {
		const user = userEvent.setup();
		mocks.csrfFetch.mockImplementation(async (_url: string, init?: { method?: string }) => (init?.method === "PATCH" ? { template: {} } : { templates }));
		render(createElement(IdentityTemplatesSection), { locale: "en" });
		await screen.findByText("Night shift");
		await user.click(screen.getAllByRole("button", { name: "Edit" })[0]!);
		const editor = await screen.findByRole("dialog", { name: "Night shift" });
		expect(within(editor).getByText(/3 accounts use this template/)).toBeInTheDocument();
		await user.click(within(editor).getByLabelText("Use the SSH terminal and remote desktop"));
		await user.click(within(editor).getByRole("button", { name: "Save template" }));
		const question = await screen.findByRole("dialog", { name: "Save a template in use?" });
		expect(question).toHaveTextContent("3 accounts use the template “Night shift”");
		expect(mocks.csrfFetch).not.toHaveBeenCalledWith(expect.stringContaining("/api/identity-templates/"), expect.objectContaining({ method: "PATCH" }));
		await user.click(within(question).getByRole("button", { name: "Save and apply" }));
		await waitFor(() => expect(mocks.csrfFetch).toHaveBeenCalledWith("/api/identity-templates/tpl_custom", expect.objectContaining({ method: "PATCH" })));
		const patch = mocks.csrfFetch.mock.calls.find(([, init]) => (init as { method?: string } | undefined)?.method === "PATCH")!;
		const body = JSON.parse(String((patch[1] as { body: string }).body));
		expect([...body.permissions].sort()).toEqual(["server:read", "server:ssh"]);
	});

	it("asks before dropping ticked permissions, starts from a built-in one, and ticks a group at once", async () => {
		const user = userEvent.setup();
		mocks.csrfFetch.mockResolvedValue({ templates });
		render(createElement(IdentityTemplatesSection), { locale: "en" });
		await user.click(await screen.findByRole("button", { name: "New template" }));
		const editor = await screen.findByRole("dialog", { name: "New template" });
		await user.selectOptions(within(editor).getByLabelText("Copy permissions from a built-in template"), "identity:operator");
		expect(within(editor).getByLabelText("View servers")).toBeChecked();
		expect(within(editor).getByLabelText("Use the SSH terminal and remote desktop")).toBeChecked();
		await user.click(within(editor).getByRole("button", { name: "Select every permission in Servers" }));
		expect(within(editor).getByLabelText("Add and edit servers")).toBeChecked();
		await user.click(within(editor).getByRole("button", { name: "Cancel" }));
		expect(await screen.findByRole("dialog", { name: "Discard unsaved changes?" })).toBeInTheDocument();
	});

	it("changes a member's template only on Apply, not as the picker moves", async () => {
		const user = userEvent.setup();
		const member = { joinedAt: "2026-01-01T00:00:00.000Z", identityTemplate: { id: "identity:viewer", name: "viewer", isBuiltin: true }, user: { id: "u_1", username: "alice", displayName: "Alice", status: "ACTIVE" } };
		mocks.csrfFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
			if (init?.method === "PATCH") return { success: true };
			if (String(url).startsWith("/api/teams/")) return { members: [member] };
			if (String(url).startsWith("/api/identity-templates")) return { templates: [{ id: "identity:viewer", name: "viewer", isBuiltin: true }, { id: "identity:operator", name: "operator", isBuiltin: true }] };
			return { users: [], totalPages: 1 };
		});
		render(createElement(CustomerMembersDialog, { customer: { id: "team_1", name: "Acme" } as never, onClose: vi.fn(), onChanged: vi.fn() }), { locale: "en" });
		const picker = (await screen.findAllByLabelText("Identity template"))[0]!;
		await user.selectOptions(picker, "identity:operator");
		expect(mocks.csrfFetch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: "PATCH" }));
		await user.click(screen.getByRole("button", { name: "Apply the chosen identity template to @alice" }));
		await waitFor(() => expect(mocks.csrfFetch).toHaveBeenCalledWith("/api/teams/team_1/members/u_1", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ identityTemplateId: "identity:operator" }) })));
	});
});
