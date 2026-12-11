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
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});
import { UserManagementClient } from "@/app/users/users-client";

describe("S2-P2-11: a temporary password is generated, shown and copied, not typed blind", () => {
	const users = [
		{ id: "admin_1", username: "root", displayName: "Root", status: "ACTIVE", mustChangePassword: false, createdAt: "2026-01-01T00:00:00.000Z", accountType: "admin", customer: null, identityTemplate: null, loginLockedUntil: null },
		{ id: "user_1", username: "alice", displayName: "Alice", status: "ACTIVE", mustChangePassword: false, createdAt: "2026-01-01T00:00:00.000Z", accountType: "customer", customer: { id: "team_1", name: "Acme", deleted: false }, identityTemplate: null, loginLockedUntil: "2026-12-10T12:00:00.000Z" },
	];
	const patches: Array<Record<string, unknown>> = [];
	const backend = () => {
		patches.length = 0;
		mocks.csrfFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
			if (url === "/api/teams") return { teams: [{ id: "team_1", name: "Acme" }] };
			if (url === "/api/identity-templates") return { templates: [{ id: "identity:viewer", name: "viewer", isBuiltin: true }] };
			if (init?.method === "PATCH") { patches.push(JSON.parse(String(init.body))); return { success: true }; }
			if (init?.method === "POST") return { success: true, userId: "user_new" };
			return { users, total: users.length };
		});
	};
	const rowOf = (name: string) => screen.getByText(`@${name}`).closest("[class*='justify-between']") as HTMLElement;

	it("sends an administrator to their own password page instead of a blind reset of it", async () => {
		backend();
		render(createElement(UserManagementClient, { canManage: true, currentUserId: "admin_1" }), { locale: "en" });
		await screen.findByText("@root");
		expect(within(rowOf("root")).queryByRole("button", { name: "Reset password" })).not.toBeInTheDocument();
		expect(within(rowOf("root")).getByRole("link", { name: "Change my password" })).toHaveAttribute("href", "/account/password");
		expect(within(rowOf("alice")).getByRole("button", { name: "Reset password" })).toBeInTheDocument();
		expect(within(rowOf("alice")).getByText("Sign-in locked")).toBeInTheDocument();
	});

	it("generates the new password in view and shows it once after the reset, with a copy button", async () => {
		const user = userEvent.setup();
		backend();
		render(createElement(UserManagementClient, { canManage: true, currentUserId: "admin_1", passwordRules: { minLength: 12, requireUppercase: true, requireNumber: true, requireSpecial: true } }), { locale: "en" });
		await screen.findByText("@alice");
		await user.click(within(rowOf("alice")).getByRole("button", { name: "Reset password" }));
		const dialog = await screen.findByRole("dialog", { name: /Reset alice's password/ });
		const field = within(dialog).getByLabelText("New password") as HTMLInputElement;
		expect(field).toHaveAttribute("type", "password");
		await user.click(within(dialog).getByRole("button", { name: "Show New password" }));
		expect(field).toHaveAttribute("type", "text");
		await user.click(within(dialog).getByRole("button", { name: "Hide New password" }));
		await user.click(within(dialog).getByRole("button", { name: "Generate strong password" }));
		const generated = field.value;
		expect(generated.length).toBeGreaterThanOrEqual(16);
		expect(field).toHaveAttribute("type", "text");
		await user.click(within(dialog).getByRole("button", { name: "Reset password" }));
		await waitFor(() => expect(patches).toEqual([{ userId: "user_1", action: "reset_password", newPassword: generated }]));
		const once = await screen.findByRole("dialog", { name: "Temporary password for alice" });
		expect(within(once).getByTestId("one-time-password")).toHaveTextContent(generated);
		expect(within(once).getByRole("button", { name: "Copy password" })).toBeInTheDocument();
		await user.click(within(once).getByRole("button", { name: "I have saved it" }));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Temporary password for alice" })).not.toBeInTheDocument());
	});

	it("lifts a sign-in lockout from the row, and filters the directory by status and customer", async () => {
		const user = userEvent.setup();
		backend();
		window.history.replaceState({}, "", "/users");
		try {
			render(createElement(UserManagementClient, { canManage: true, currentUserId: "admin_1" }), { locale: "en" });
			await screen.findByText("@alice");
			await user.click(within(rowOf("alice")).getByRole("button", { name: "Unlock sign-in" }));
			await waitFor(() => expect(patches).toEqual([{ userId: "user_1", action: "unlock_login" }]));
			// Not offered on one's own row: an administrator signed in is not locked out.
			expect(within(rowOf("root")).queryByRole("button", { name: "Unlock sign-in" })).not.toBeInTheDocument();

			await user.selectOptions(screen.getByLabelText("Filter by status"), "DISABLED");
			await waitFor(() => expect(mocks.csrfFetch).toHaveBeenLastCalledWith(expect.stringContaining("&status=DISABLED")));
			await waitFor(() => expect(screen.getByLabelText("Filter by customer")).toHaveTextContent("Acme"));
			await user.selectOptions(screen.getByLabelText("Filter by customer"), "admins");
			await waitFor(() => expect(mocks.csrfFetch).toHaveBeenLastCalledWith(expect.stringMatching(/&status=DISABLED&customer=admins$/)));
		} finally {
			window.history.replaceState({}, "", "/");
		}
	});
});

/* ── S5-P2-9 ─────────────────────────────────────────────────────────────────────────────────────────── */

import { permissionsChangedError, PERMISSIONS_CHANGED } from "@/app/api/users/permissions/route-patch";
import { isPermissionsChangedError, UserPermissionPanel } from "@/app/users/user-permission-panel";
import { ApiError } from "@/lib/http/api-client-error";
import { ConflictError } from "@/lib/errors";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";

describe("S5-P2-9: a stale permission editor is told what happened, and can read the account again", () => {
	it("answers a stale save with its own reason and sentence, not as a busy lock", () => {
		const error = withApiCopyLocale("en", () => permissionsChangedError());
		expect(error).toBeInstanceOf(ConflictError);
		expect(error.status).toBe(409);
		expect(error.details).toEqual({ reason: PERMISSIONS_CHANGED });
		expect(error.message).toContain("changed elsewhere");
		expect(withApiCopyLocale("zh", () => permissionsChangedError()).message).toContain("在别处被修改");
		// Recognised from the body, which production builds keep (ApiError.details is left out there).
		expect(isPermissionsChangedError(new ApiError(409, { code: "CONFLICT", message: error.message, details: { reason: PERMISSIONS_CHANGED } }))).toBe(true);
		expect(isPermissionsChangedError(new ApiError(409, { code: "CONFLICT", message: "busy" }))).toBe(false);
		expect(isPermissionsChangedError(new Error("x"))).toBe(false);
	});

	const payload = () => ({
		version: "v1",
		servers: [], storageNodes: [],
		identityTemplates: [
			{ id: "identity:viewer", name: "viewer", isBuiltin: true, permissions: ["server:read"] },
			{ id: "identity:operator", name: "operator", isBuiltin: true, permissions: ["server:read", "server:ssh"] },
		],
		nextCursor: { servers: null, storageNodes: null, identityTemplates: null },
		user: {
			id: "user_2", username: "bob", displayName: null, accountType: "customer", inactiveMembership: null, teamId: "team_1",
			identityTemplateId: "identity:viewer", effectivePermissions: ["server:read"], storageAccess: [], serverAccess: [],
		},
		customers: [{ id: "team_1", name: "Acme" }],
	});

	it("offers to reload the latest permissions in place, and asks before Cancel drops a change", async () => {
		const user = userEvent.setup();
		let reads = 0;
		mocks.csrfFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
			if (init?.method === "PATCH") throw new ApiError(409, { code: "CONFLICT", message: "This account's permissions were changed elsewhere, so your changes were not saved.", details: { reason: PERMISSIONS_CHANGED } });
			if (String(url).startsWith("/api/users/permissions")) { reads++; return payload(); }
			return {};
		});
		const onClose = vi.fn();
		render(createElement(UserPermissionPanel, { userId: "user_2", username: "bob", onClose, onSaved: vi.fn() }), { locale: "en" });
		const template = await screen.findByLabelText("Identity template");
		await user.selectOptions(template, "identity:operator");
		await user.click(screen.getByRole("button", { name: "Save" }));
		const notice = await screen.findByTestId("permissions-changed-elsewhere");
		expect(notice).toHaveTextContent("changed elsewhere");
		// The dialog stays open; saving again would only meet the same refusal.
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
		expect(onClose).not.toHaveBeenCalled();

		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(await screen.findByRole("dialog", { name: "Discard unsaved changes?" })).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Keep editing" }));

		const before = reads;
		await user.click(within(notice).getByRole("button", { name: "Reload latest" }));
		await waitFor(() => expect(reads).toBeGreaterThan(before));
		await waitFor(() => expect(screen.getByLabelText("Identity template")).toHaveValue("identity:viewer"));
		expect(screen.queryByTestId("permissions-changed-elsewhere")).not.toBeInTheDocument();
	});
});
