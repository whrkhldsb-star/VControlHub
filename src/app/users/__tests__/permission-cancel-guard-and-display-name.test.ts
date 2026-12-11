/**
 * OP3 (Wave B): the Shard 2 and Shard 5 (non-AI) UX polish items still open on e73eb0b43.
 *
 * Each block names the item it pins. The code under test runs for real; only what it reaches outside the process
 * (the database, the browser's fetch, the router, the Docker engine and its CLI) is stood in for. Items that were
 * already fixed on that commit keep the tests that came with their fix.
 */
import { createElement, type ComponentProps } from "react";
import { screen, waitFor, within } from "@testing-library/react";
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
import { interpolate } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { en as commonEn } from "@/lib/i18n/dictionaries/common";
import { en as usersEn } from "@/lib/i18n/dictionaries/users";
import { en as usersPermEn } from "@/lib/i18n/dictionaries/users-perm";
import { UserPermissionPanel } from "@/app/users/user-permission-panel";
import { UsersDisplayNameDialog } from "@/app/users/users-forms";
import { UserManagementClient } from "@/app/users/users-client";
import { USER_DISPLAY_NAME_MAX } from "@/lib/user/limits";

const t = (dictionary: Record<string, string>, key: string, vars?: Record<string, string | number>) => {
	const text = dictionary[key];
	if (text === undefined) throw new Error(`missing dictionary key ${key}`);
	return vars ? interpolate(text, vars) : text;
};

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

/* ── S2-8: a half-chosen account destination counts as unsaved ─────────────────────────────────────────── */

describe("S2-8: the permission editor asks before Cancel drops a destination that is only half chosen", () => {
	const payload = () => ({
		version: "v1",
		servers: [], storageNodes: [],
		identityTemplates: [{ id: "identity:viewer", name: "viewer", isBuiltin: true, permissions: ["server:read"] }],
		nextCursor: { servers: null, storageNodes: null, identityTemplates: null },
		user: {
			id: "user_9", username: "carol", displayName: null, accountType: "admin", inactiveMembership: null, teamId: null,
			identityTemplateId: null, effectivePermissions: [], storageAccess: [], serverAccess: [],
		},
		customers: [{ id: "team_1", name: "Acme" }],
	});

	it("treats an administrator switched to a customer account, with nothing picked yet, as input to keep", async () => {
		const user = userEvent.setup();
		mocks.csrfFetch.mockImplementation(async (url: string) => (String(url).startsWith("/api/users/permissions") ? payload() : {}));
		const onClose = vi.fn();
		render(createElement(UserPermissionPanel, { userId: "user_9", username: "carol", onClose, onSaved: vi.fn() }), { locale: "en" });
		await user.click(await screen.findByRole("button", { name: usersPermEn["usersPerm.account.type.customer"] }));
		await user.click(screen.getByRole("button", { name: usersPermEn["usersPerm.action.cancel"] }));
		expect(await screen.findByRole("dialog", { name: commonEn["common.unsaved.title"] })).toBeInTheDocument();
		expect(onClose).not.toHaveBeenCalled();
	});

	it("closes at once when nothing was changed", async () => {
		const user = userEvent.setup();
		mocks.csrfFetch.mockImplementation(async (url: string) => (String(url).startsWith("/api/users/permissions") ? payload() : {}));
		const onClose = vi.fn();
		render(createElement(UserPermissionPanel, { userId: "user_9", username: "carol", onClose, onSaved: vi.fn() }), { locale: "en" });
		await screen.findByRole("button", { name: usersPermEn["usersPerm.account.type.customer"] });
		await user.click(screen.getByRole("button", { name: usersPermEn["usersPerm.action.cancel"] }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

/* ── S2-9: an account's display name can be changed, by whom may manage it, and it is audited ─────────── */

describe("S2-9: editing a user's display name", () => {
	function DisplayNameDialog(props: Omit<ComponentProps<typeof UsersDisplayNameDialog>, "t">) {
		const { t: translate } = useI18n();
		return createElement(UsersDisplayNameDialog, { ...props, t: translate });
	}

	it("saves a changed name, closes without a request when nothing changed, and asks before Cancel drops a typed one", async () => {
		const user = userEvent.setup();
		const onSave = vi.fn();
		const onCancel = vi.fn();
		const view = render(createElement(DisplayNameDialog, { username: "bob", displayName: "Bobby", saving: false, onSave, onCancel }), { locale: "en" });
		const field = screen.getByLabelText(usersEn["usersPage.form.displayName"]!);
		expect(field).toHaveValue("Bobby");
		expect(field).toHaveAttribute("maxLength", String(USER_DISPLAY_NAME_MAX));
		await user.click(screen.getByRole("button", { name: commonEn["common.saveChanges"] }));
		expect(onSave).not.toHaveBeenCalled();
		expect(onCancel).toHaveBeenCalledTimes(1);

		await user.clear(field);
		await user.type(field, " Robert ");
		await user.click(screen.getByRole("button", { name: usersEn["usersPage.action.cancel"] }));
		expect(await screen.findByRole("dialog", { name: commonEn["common.unsaved.title"] })).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: commonEn["common.unsaved.stay"] }));
		await user.click(screen.getByRole("button", { name: commonEn["common.saveChanges"] }));
		expect(onSave).toHaveBeenCalledWith("Robert");
		view.unmount();
	});

	it("offers the rename on every row the administrator may manage, and refreshes the list after it", async () => {
		const user = userEvent.setup();
		const row = {
			id: "u2", username: "bob", displayName: "Bobby", status: "ACTIVE", mustChangePassword: false, createdAt: "2026-01-01T00:00:00.000Z",
			accountType: "customer", customer: { id: "team-a", name: "Acme", deleted: false }, identityTemplate: null,
		};
		mocks.csrfFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
			if (init?.method === "PATCH") return { success: true };
			if (String(url).startsWith("/api/users")) return { users: [row], total: 1 };
			if (url === "/api/teams") return { teams: [] };
			if (url === "/api/identity-templates") return { templates: [] };
			return {};
		});
		render(createElement(UserManagementClient, { canManage: true, currentUserId: "admin1" }), { locale: "en" });
		const rename = await screen.findByRole("button", { name: t(usersEn, "usersPage.action.renameAria", { name: "bob" }) });
		// The name it is announced by starts with the words it shows (label in name), and says whose name.
		expect(rename).toHaveTextContent(usersEn["usersPage.action.rename"]!);
		expect(rename.getAttribute("aria-label")!.startsWith(usersEn["usersPage.action.rename"]!)).toBe(true);
		await user.click(rename);
		const dialog = await screen.findByRole("dialog", { name: t(usersEn, "usersPage.rename.title", { name: "bob" }) });
		const field = within(dialog).getByLabelText(usersEn["usersPage.form.displayName"]!);
		await user.clear(field);
		await user.type(field, "Robert");
		const reads = mocks.csrfFetch.mock.calls.filter(([url]) => String(url).startsWith("/api/users?")).length;
		await user.click(within(dialog).getByRole("button", { name: commonEn["common.saveChanges"] }));
		await waitFor(() => expect(mocks.csrfFetch).toHaveBeenCalledWith("/api/users", expect.objectContaining({
			method: "PATCH",
			body: JSON.stringify({ userId: "u2", action: "update_display_name", displayName: "Robert" }),
		})));
		await waitFor(() => expect(screen.queryByRole("dialog", { name: t(usersEn, "usersPage.rename.title", { name: "bob" }) })).not.toBeInTheDocument());
		expect(mocks.csrfFetch.mock.calls.filter(([url]) => String(url).startsWith("/api/users?")).length).toBeGreaterThan(reads);
	});
});
