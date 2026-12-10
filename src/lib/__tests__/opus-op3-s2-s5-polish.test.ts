/**
 * OP3 (Wave B): the Shard 2 and Shard 5 (non-AI) UX polish items still open on e73eb0b43.
 *
 * Each block names the item it pins. The code under test runs for real; only what it reaches outside the process
 * (the database, the browser's fetch, the router, the Docker engine and its CLI) is stood in for. Items that were
 * already fixed on that commit keep the tests that came with their fix.
 */
import { createElement, type ComponentProps } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextRequest } from "next/server";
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
vi.mock("next/navigation", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/navigation")>()),
	useRouter: () => ({ push: mocks.push, replace: vi.fn(), refresh: mocks.refresh }),
	usePathname: () => "/users",
}));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/auth/api-session", () => ({
	requireApiSession: mocks.requireApiSession,
	isSessionPayload: (value: unknown) => !(value instanceof Response),
}));
vi.mock("@/lib/auth/page-guard", () => ({ requirePagePermission: mocks.requirePagePermission }));
vi.mock("@/lib/audit/service", () => ({
	writeAuditLog: mocks.writeAuditLog,
	auditUserAction: mocks.auditUserAction,
	auditSystemAction: mocks.auditSystemAction,
}));
vi.mock("@/lib/user/row-lock", () => ({ assertCurrentUserManager: vi.fn(), lockManagedAccount: vi.fn() }));
vi.mock("@/lib/user/admin-invariant", () => ({
	assertAdminAccessMayBeRemoved: vi.fn(),
	withAdminInvariantLock: (run: (db: unknown) => unknown) => mocks.prisma.$transaction(run),
	withAccountTransaction: (run: (db: unknown) => unknown) => mocks.prisma.$transaction(run),
}));
vi.mock("@/lib/auth/team-scope", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/team-scope")>()),
	assertUserInActorScope: mocks.assertUserInActorScope,
}));
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/rate-limit")>()),
	clearAccountLoginLockoutsAsync: vi.fn(),
	accountWideLockedUntilAsync: vi.fn(async () => null),
}));
vi.mock("@/lib/server/team-access", () => ({ assertServerTeamAccess: mocks.assertServerTeamAccess }));
vi.mock("@/lib/docker/engine-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/docker/engine-client")>()),
	dockerRequest: mocks.dockerRequest,
}));
vi.mock("@/lib/concurrency/advisory-lock", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/concurrency/advisory-lock")>()),
	acquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/quick-service/app-source-sync", () => ({ getRemoteApps: vi.fn(async () => []) }));
vi.mock("@/lib/playbook/service", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/playbook/service")>()),
	listRecentPlaybookRunsForPlaybooks: mocks.recentRuns,
}));
vi.mock("@/lib/i18n/translations", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/i18n/translations")>()),
	getServerLocale: async () => "en",
}));
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	// Callback-style execFile, so the real util.promisify in compose-projects works on it.
	const execFile = (
		file: string,
		args?: string[] | object,
		options?: object | ((err: Error | null, stdout: string, stderr: string) => void),
		callback?: (err: Error | null, stdout: string, stderr: string) => void,
	) => {
		const argv = Array.isArray(args) ? args : [];
		const done = typeof options === "function" ? options : callback;
		Promise.resolve().then(() => mocks.runFile(file, argv)).then(
			(result: { stdout?: string; stderr?: string }) => done?.(null, String(result?.stdout ?? ""), String(result?.stderr ?? "")),
			(error: Error) => done?.(error, "", ""),
		);
		return undefined;
	};
	return { ...actual, execFile, default: { ...actual, execFile } };
});

import type { Permission } from "@/lib/auth/rbac";
import { ApiError } from "@/lib/http/api-client-error";
import { interpolate } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/use-locale";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { en as authEn } from "@/lib/i18n/dictionaries/auth";
import { en as auditEn, zh as auditZh } from "@/lib/i18n/dictionaries/audit";
import { en as commonEn } from "@/lib/i18n/dictionaries/common";
import { en as dockerEn } from "@/lib/i18n/dictionaries/docker";
import { en as loginEn } from "@/lib/i18n/dictionaries/login";
import { en as playbooksEn } from "@/lib/i18n/dictionaries/playbooks-page";
import { en as templatesEn } from "@/lib/i18n/dictionaries/templates-page";
import { en as usersEn } from "@/lib/i18n/dictionaries/users";
import { en as usersPermEn } from "@/lib/i18n/dictionaries/users-perm";
import { pending2faExpiresAt } from "@/lib/auth/session";
import { isExpiredChallengeError, Verify2faForm } from "@/app/login/verify-2fa/verify-2fa-form";
import { normalizeSecondFactorInput, TwoFactorSettings } from "@/components/two-factor-settings";
import { UserPermissionPanel } from "@/app/users/user-permission-panel";
import { UsersDisplayNameDialog } from "@/app/users/users-forms";
import { UserManagementClient } from "@/app/users/users-client";
import { updateUserSchema, USER_PATCH_ACTIONS } from "@/lib/user/schema";
import { USER_DISPLAY_NAME_MAX } from "@/lib/user/limits";
import { playbookHref } from "@/lib/ui/deep-links";
import { playbookCardId, PlaybookListClient, visiblePlaybooks } from "@/app/playbooks/playbook-list-client";
import { PlaybookForm } from "@/app/playbooks/playbook-form";
import { cronExpressionProblem } from "@/lib/scheduled-task/describe-cron";
import { listTemplatePage } from "@/lib/command-template/service";
import { TEMPLATE_LIST_LIMIT, TEMPLATE_LIST_MAX_OFFSET } from "@/lib/command-template/list-limits";
import { appendTemplatePage, TemplateListClient } from "@/app/templates/template-list-client";
import type { Template } from "@/app/templates/template-types";
import { DockerResourcesPanel } from "@/app/docker/docker-resources-panel";
import {
	buildComposeCliArgs,
	composeUnavailableMessage,
	isComposeCliFallbackError,
	isComposeCliMissingError,
	isComposeConfigMissingError,
	runComposeProjectAction,
} from "@/lib/docker/compose-projects";
import { hubHostDockerScope, remoteVpsDockerScope } from "@/lib/docker/engine-client";

const usersRoute = await import("@/app/api/users/route");
const searchRoute = await import("@/app/api/search/route");
const templatesRoute = await import("@/app/api/command-templates/route");
const containersRoute = await import("@/app/api/docker/containers/route");
const PlaybooksPage = (await import("@/app/playbooks/page")).default;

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
	it("accepts a rename with its name, an empty one (the username is shown), and nothing longer or broken", () => {
		expect(USER_PATCH_ACTIONS).toContain("update_display_name");
		expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name", displayName: "Ops lead" }).success).toBe(true);
		expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name", displayName: "" }).success).toBe(true);
		expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name" }).success).toBe(false);
		expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name", displayName: "a".repeat(USER_DISPLAY_NAME_MAX + 1) }).success).toBe(false);
		expect(updateUserSchema.safeParse({ userId: "u1", action: "update_display_name", displayName: "two\nlines" }).success).toBe(false);
	});

	const patch = (body: Record<string, unknown>) => usersRoute.PATCH(new Request("http://local/api/users", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	}));
	const target = { username: "bob", displayName: "Bobby", twoFactorEnabled: false, teamMembership: { teamId: "team-a" } };

	it("changes only the name, and records from what to what", async () => {
		mocks.prisma.user.findUnique.mockResolvedValue(target);
		const response = await patch({ userId: "u2", action: "update_display_name", displayName: "  Robert  " });
		expect(response.status).toBe(200);
		// Sessions, API tokens and sign-in state stay: no epoch bump, no token revocation.
		expect(mocks.prisma.user.update).toHaveBeenCalledWith({ where: { id: "u2" }, data: { displayName: "Robert" } });
		expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({
			action: "user.display_name_update",
			severity: "INFO",
			teamId: "team-a",
			detail: { targetUsername: "bob", previousDisplayName: "Bobby", displayName: "Robert" },
		}), mocks.prisma);
	});

	it("clears the name with an empty one, and does nothing for the name the account already has", async () => {
		mocks.prisma.user.findUnique.mockResolvedValue(target);
		expect((await patch({ userId: "u2", action: "update_display_name", displayName: "" })).status).toBe(200);
		expect(mocks.prisma.user.update).toHaveBeenCalledWith({ where: { id: "u2" }, data: { displayName: null } });

		vi.clearAllMocks();
		mocks.prisma.$transaction.mockImplementation(async (run: (db: typeof mocks.prisma) => unknown) => run(mocks.prisma));
		mocks.requireApiPermission.mockResolvedValue({ session: admin });
		mocks.prisma.user.findUnique.mockResolvedValue(target);
		expect((await patch({ userId: "u2", action: "update_display_name", displayName: "Bobby" })).status).toBe(200);
		expect(mocks.prisma.user.update).not.toHaveBeenCalled();
		expect(mocks.writeAuditLog).not.toHaveBeenCalled();
	});

	it("labels the new audit action in both languages", () => {
		expect(auditZh["audit.action.user.display_name_update"]).toBeTruthy();
		expect(auditEn["audit.action.user.display_name_update"]).toBeTruthy();
		expect(auditEn["audit.detailKey.previousDisplayName"]).toBe("Previous display name");
	});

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

/* ── S5-1: a playbook search hit opens the list filtered to it, scrolled to it and marked ───────────────── */

describe("S5-1: playbook search results link to the playbook itself", () => {
	it("builds the link with the search and the playbook to highlight", () => {
		expect(playbookHref("pb_1", "Nightly backup")).toBe("/playbooks?q=Nightly+backup&highlight=pb_1");
		expect(playbookHref("pb_1")).toBe("/playbooks?highlight=pb_1");
	});

	it("links each playbook hit to its own card, keyed apart from a same-named one", async () => {
		mocks.requireApiSession.mockResolvedValue({ userId: "u1", username: "op", roles: [], permissions: ["playbook:read"], currentTeamId: "team-a" });
		mocks.prisma.playbook.findMany.mockResolvedValue([
			{ id: "pb_1", name: "Nightly", description: null },
			{ id: "pb_2", name: "Nightly", description: "second" },
		]);
		const response = await searchRoute.GET(new Request("http://local/api/search?q=nightly"));
		const body = await response.json() as { results: Array<{ id: string; href: string; category: string }> };
		expect(body.results.map(({ id, href, category }) => ({ id, href, category }))).toEqual([
			{ id: "playbook:pb_1", href: "/playbooks?q=Nightly&highlight=pb_1", category: "playbook" },
			{ id: "playbook:pb_2", href: "/playbooks?q=Nightly&highlight=pb_2", category: "playbook" },
		]);
	});

	it("puts the linked playbook first among those the search finds", () => {
		const rows = [
			{ id: "a", name: "Nightly backup", description: null },
			{ id: "b", name: "Restart web", description: "nightly too" },
			{ id: "c", name: "Nightly cleanup", description: null },
		];
		expect(visiblePlaybooks(rows, "nightly", "c").map((row) => row.id)).toEqual(["c", "a", "b"]);
		expect(visiblePlaybooks(rows, "restart", "c").map((row) => row.id)).toEqual(["b"]);
		expect(visiblePlaybooks(rows, "", "").map((row) => row.id)).toEqual(["a", "b", "c"]);
	});

	const playbook = (id: string, name: string) => ({
		id, name, description: null, triggerType: "manual" as const, triggerConfig: {}, steps: [], chainRetry: 0, enabled: true,
		nextRunAt: null, lastTriggeredAt: null, ownerActive: true, createdAt: "2026-01-01T00:00:00.000Z",
	});

	it("fills the search box from the link, scrolls to the playbook and marks it", async () => {
		const scrollIntoView = vi.fn();
		const original = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scrollIntoView;
		try {
			window.history.replaceState(null, "", "/playbooks?q=Nightly&highlight=pb_2");
			render(createElement(PlaybookListClient, {
				playbooks: [playbook("pb_1", "Nightly"), playbook("pb_2", "Nightly"), playbook("pb_3", "Weekly")],
				runsByPlaybook: {}, servers: [], canManage: false, canRun: false,
			}), { locale: "en" });
			expect(screen.getByRole("searchbox")).toHaveValue("Nightly");
			const card = document.getElementById(playbookCardId("pb_2"))!;
			expect(card).toHaveAttribute("data-highlighted");
			expect(document.getElementById(playbookCardId("pb_1"))).not.toHaveAttribute("data-highlighted");
			expect(document.getElementById(playbookCardId("pb_3"))).toBeNull();
			await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
			expect(scrollIntoView.mock.contexts[0]).toBe(card);
		} finally {
			Element.prototype.scrollIntoView = original;
		}
	});

	it("says so when the linked playbook is not there, and lets the notice go", async () => {
		const user = userEvent.setup();
		window.history.replaceState(null, "", "/playbooks?highlight=pb_gone");
		render(createElement(PlaybookListClient, { playbooks: [playbook("pb_1", "Nightly")], runsByPlaybook: {}, servers: [], canManage: false, canRun: false }), { locale: "en" });
		const notice = screen.getByTestId("playbook-highlight-missing");
		expect(notice).toHaveTextContent(playbooksEn["playbooksPage.highlight.missing"]!);
		await user.click(within(notice).getByRole("button", { name: commonEn["common.close"] }));
		expect(screen.queryByTestId("playbook-highlight-missing")).not.toBeInTheDocument();
		expect(window.location.search).toBe("");
	});

	it("shows the linked playbook on the page even when it sits past its first hundred", async () => {
		const session = { userId: "u1", username: "op", roles: [], permissions: ["playbook:read"], currentTeamId: "team-a" };
		mocks.requirePagePermission.mockResolvedValue(session);
		const row = (id: string, name: string) => ({
			id, name, description: null, triggerType: "manual", triggerConfig: {}, steps: [], chainRetry: 0, enabled: true,
			nextRunAt: null, lastTriggeredAt: null, createdAt: new Date("2026-01-01T00:00:00Z"), createdById: null, creator: null, teamId: "team-a",
		});
		mocks.prisma.playbook.findMany.mockResolvedValue([row("pb_1", "First")]);
		mocks.prisma.playbook.findFirst.mockResolvedValue(row("pb_far", "Far away"));
		const page = await PlaybooksPage({ searchParams: Promise.resolve({ highlight: "pb_far" }) });
		const props = page.props.children[0].props as { playbooks: Array<{ id: string }> };
		expect(props.playbooks.map((item) => item.id)).toEqual(["pb_far", "pb_1"]);
		expect(mocks.prisma.playbook.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "pb_far" }) }));

		// Anything that is not an id is not looked up.
		mocks.prisma.playbook.findFirst.mockClear();
		await PlaybooksPage({ searchParams: Promise.resolve({ highlight: "../../etc" }) });
		expect(mocks.prisma.playbook.findFirst).not.toHaveBeenCalled();
	});
});

/* ── S5-5: templates past the first page are reachable ──────────────────────────────────────────────── */

describe("S5-5: the templates list says how many it shows of how many, and loads the rest", () => {
	const session = { userId: "u1", username: "op", roles: [], permissions: ["command:read"] as Permission[], currentTeamId: "team-a" };
	const dbRow = (id: string) => ({
		id, name: `Template ${id}`, description: null, command: "uptime", rollbackCommand: null, variables: [], tags: [], isBuiltin: false,
		createdById: "u1", teamId: "team-a", createdAt: new Date("2026-01-01T00:00:00Z"), creator: null,
	});

	beforeEach(() => {
		// Every built-in template is seeded already; the list itself holds seven.
		mocks.prisma.commandTemplate.count.mockImplementation(async (args?: { where?: Record<string, unknown> }) =>
			args?.where && Object.keys(args.where).length === 1 && args.where.isBuiltin === true ? 1_000 : 7);
	});

	it("reads one page from where it starts, in a stable order, with the total", async () => {
		mocks.prisma.commandTemplate.findMany.mockResolvedValue([dbRow("c"), dbRow("d"), dbRow("e")]);
		const page = await listTemplatePage(session, 2, 2);
		expect(page).toMatchObject({ truncated: true, limit: 2, offset: 2, total: 7 });
		expect(page.rows.map((row) => row.id)).toEqual(["c", "d"]);
		expect(mocks.prisma.commandTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({
			skip: 2,
			take: 3,
			orderBy: [{ isBuiltin: "desc" }, { name: "asc" }, { id: "asc" }],
		}));
		expect(TEMPLATE_LIST_LIMIT).toBe(200);
	});

	it("serves a later page through the API, and refuses an offset past the bound", async () => {
		mocks.requireApiPermission.mockResolvedValue({ session });
		mocks.prisma.commandTemplate.findMany.mockResolvedValue([dbRow("x")]);
		const response = await templatesRoute.GET(new Request("http://local/api/command-templates?offset=200"));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ truncated: false, offset: 200, total: 201 });
		expect(mocks.prisma.commandTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 200, take: 201 }));

		const refused = await templatesRoute.GET(new Request(`http://local/api/command-templates?offset=${TEMPLATE_LIST_MAX_OFFSET + 1}`));
		expect(refused.status).toBe(400);
	});

	const listed = (id: string): Template => ({
		id, name: `Template ${id}`, description: null, command: "uptime", rollbackCommand: null, variables: [], tags: [],
		isBuiltin: false, createdAt: "2026-01-01T00:00:00.000Z", creator: null, bodyHidden: false, canEdit: true,
	});

	it("appends a page once per template", () => {
		expect(appendTemplatePage([listed("a"), listed("b")], [listed("b"), listed("c")]).map((row) => row.id)).toEqual(["a", "b", "c"]);
	});

	it("loads the next page on request and stops offering it when the list is whole", async () => {
		const user = userEvent.setup();
		mocks.csrfFetch.mockResolvedValueOnce({ templates: [listed("b")], truncated: false, limit: 200, total: 2 });
		render(createElement(TemplateListClient, { templates: [listed("a")], servers: [], canCreate: false, truncated: true, listLimit: 200, listTotal: 2 }), { locale: "en" });
		expect(screen.getByTestId("templates-truncated")).toHaveTextContent("Showing 1 of 2 templates");
		await user.click(screen.getByTestId("templates-load-more"));
		await waitFor(() => expect(mocks.csrfFetch).toHaveBeenCalledWith("/api/command-templates?offset=1"));
		expect(await screen.findByText("Template b")).toBeInTheDocument();
		expect(screen.getByText("Template a")).toBeInTheDocument();
		expect(screen.queryByTestId("templates-truncated")).not.toBeInTheDocument();
		expect(screen.queryByTestId("templates-load-more")).not.toBeInTheDocument();
	});

	it("says a failed load in a toast and keeps what is listed", async () => {
		const user = userEvent.setup();
		mocks.csrfFetch.mockRejectedValueOnce(new Error("offline"));
		render(createElement(TemplateListClient, { templates: [listed("a")], servers: [], canCreate: false, truncated: true, listLimit: 200, listTotal: 3 }), { locale: "en" });
		await user.click(screen.getByTestId("templates-load-more"));
		expect(await screen.findByText("offline")).toBeInTheDocument();
		expect(screen.getByText("Template a")).toBeInTheDocument();
		expect(screen.getByTestId("templates-load-more")).toBeInTheDocument();
		expect(templatesEn["templatesPage.loadMoreFailed"]).toBeTruthy();
	});
});

/* ── S5-8: Docker resource details in a dialog, and a volume's deletion says what it loses ───────────── */

describe("S5-8: Docker resources", () => {
	beforeEach(() => {
		mocks.csrfFetch.mockImplementation(async (url: string) => {
			const address = String(url);
			if (address.includes("name=")) return { data: { Name: "shared-net", Marker: "inspected-network" } };
			if (address.includes("type=networks")) return { data: [{ Name: "shared-net", Driver: "bridge", Scope: "local" }] };
			return { data: { Volumes: [{ Name: "cache", Driver: "local" }] } };
		});
	});

	it("opens a resource's details in a dialog over the page, closed by its own button", async () => {
		const user = userEvent.setup();
		render(createElement(DockerResourcesPanel, { serverId: "srv_1", serverLabel: "web-01" }), { locale: "en" });
		await user.click(await screen.findByRole("button", { name: t(dockerEn, "dockerResources.inspectAria", { kind: dockerEn["dockerResources.kind.network"]!, name: "shared-net" }) }));
		const dialog = await screen.findByRole("dialog", { name: t(dockerEn, "dockerResources.inspect.title", { kind: dockerEn["dockerResources.kind.network"]!, name: "shared-net" }) });
		expect(within(dialog).getByText(/inspected-network/)).toBeInTheDocument();
		const closeButtons = within(dialog).getAllByRole("button", { name: dockerEn["dockerResources.close"] });
		await user.click(closeButtons[closeButtons.length - 1]!);
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(screen.queryByText(/inspected-network/)).not.toBeInTheDocument();
	});

	it("warns of permanent data loss before a volume is deleted, and only then", async () => {
		const user = userEvent.setup();
		render(createElement(DockerResourcesPanel, { serverId: "srv_1", serverLabel: "web-01" }), { locale: "en" });
		const volume = dockerEn["dockerResources.kind.volume"]!;
		await user.click(await screen.findByRole("button", { name: t(dockerEn, "dockerResources.deleteAria", { kind: volume, name: "cache" }) }));
		const dialog = screen.getByRole("dialog");
		expect(within(dialog).getByTestId("docker-volume-data-loss")).toHaveTextContent(t(dockerEn, "dockerResources.confirm.volumeDataLoss", { name: "cache" }));
		expect(within(dialog).getByText("web-01")).toBeInTheDocument();
		await user.click(within(dialog).getByRole("button", { name: dockerEn["dockerResources.cancel"] }));

		await user.click(screen.getByRole("button", { name: t(dockerEn, "dockerResources.deleteAria", { kind: dockerEn["dockerResources.kind.network"]!, name: "shared-net" }) }));
		expect(within(screen.getByRole("dialog")).queryByTestId("docker-volume-data-loss")).not.toBeInTheDocument();
	});
});

/* ── S5-9: a container's audit row says what it ran ───────────────────────────────────────────────────── */

describe("S5-9: container actions record the container's name and image", () => {
	it("keeps the image of a removed container in its audit row", async () => {
		const tenant = { userId: "u7", username: "ops", roles: [], permissions: ["docker:manage"], currentTeamId: "team-a" };
		mocks.requireApiPermission.mockResolvedValue({ session: tenant });
		mocks.assertServerTeamAccess.mockResolvedValue({ ok: true, server: { id: "srv", teamId: "team-a" } });
		const scope = remoteVpsDockerScope("srv", "server");
		mocks.dockerRequest
			// Asked before the removal: a removed container cannot be looked up.
			.mockResolvedValueOnce({ scope, result: { ok: true, status: 200, data: { Name: "/shop-web", Config: { Image: "nginx:1.27" } } } })
			.mockResolvedValueOnce({ scope, result: { ok: true, status: 204, data: {} } });
		const response = await containersRoute.POST(new NextRequest("http://local/api/docker/containers", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: "abc123", action: "remove", serverId: "srv" }),
		}));
		expect(response.status).toBe(200);
		expect(mocks.dockerRequest.mock.calls.map(([path]) => path)).toEqual(["/containers/abc123/json", "/containers/abc123?force=true"]);
		expect(mocks.auditUserAction).toHaveBeenCalledWith("u7", "docker.container.remove", {
			containerId: "abc123", containerName: "shop-web", image: "nginx:1.27", serverId: "srv", status: 204, ok: true,
		}, "WARNING", "team-a");
	});
});

/* ── S5-10: Compose on a host without the plugin ─────────────────────────────────────────────────────── */

describe("S5-10: Compose runs through docker-compose where the plugin is missing, and says what to install", () => {
	const container = (labels: Record<string, string>) => ({
		Id: "c1", Names: ["/site-web-1"], State: "running", Status: "Up", Image: "nginx:latest",
		Labels: { "com.docker.compose.project": "site", "com.docker.compose.service": "web", ...labels },
	});
	const withConfig = container({ "com.docker.compose.project.config_files": "/srv/site/compose.yml" });
	const listing = (data: unknown[]) => ({ scope: hubHostDockerScope, result: { ok: true, status: 200, data } });
	const notADockerCommand = () => Object.assign(new Error("exit 1"), { code: 1, stdout: "", stderr: "docker: 'compose' is not a docker command." });

	it("builds the standalone command with the same project, files and action", () => {
		const plugin = buildComposeCliArgs("site", "up", { configFiles: "/srv/site/compose.yml" });
		const standalone = buildComposeCliArgs("site", "up", { configFiles: "/srv/site/compose.yml" }, "standalone");
		expect(plugin.argv).toEqual(["docker", "compose", "-p", "site", "-f", "/srv/site/compose.yml", "up", "-d", "--remove-orphans"]);
		expect(standalone.argv).toEqual(["docker-compose", "-p", "site", "-f", "/srv/site/compose.yml", "up", "-d", "--remove-orphans"]);
		// docker-compose 1.x has no --format.
		expect(buildComposeCliArgs("site", "ps", {}, "standalone").argv).toEqual(["docker-compose", "-p", "site", "ps"]);
		expect(standalone.remoteCommand).toBe("'docker-compose' '-p' 'site' '-f' '/srv/site/compose.yml' 'up' '-d' '--remove-orphans'");
	});

	it("tells a missing Compose from a missing project file, and both from an ordinary failure", () => {
		expect(isComposeCliMissingError("sh: 1: docker-compose: not found")).toBe(true);
		expect(isComposeCliMissingError("bash: docker-compose: command not found")).toBe(true);
		expect(isComposeCliMissingError("docker: 'compose' is not a docker command.")).toBe(true);
		expect(isComposeCliMissingError("no configuration file provided: not found")).toBe(false);
		expect(isComposeConfigMissingError("no configuration file provided: not found")).toBe(true);
		expect(isComposeConfigMissingError("docker: 'compose' is not a docker command.")).toBe(false);
		expect(isComposeCliFallbackError("Error response from daemon: network site_default not found")).toBe(false);
	});

	it("brings a project up with docker-compose when docker compose is not there", async () => {
		mocks.dockerRequest.mockResolvedValue(listing([withConfig]));
		mocks.runFile.mockImplementation(async (file: string) => {
			if (file === "docker") throw notADockerCommand();
			return { stdout: "Creating site_web_1 ... done", stderr: "" };
		});
		const result = await runComposeProjectAction({ project: "site", action: "up" });
		expect(result).toMatchObject({ mode: "compose-cli", action: "up", project: "site" });
		expect(mocks.runFile.mock.calls.map(([file, argv]) => [file, ...(argv as string[])].join(" "))).toEqual([
			"docker compose -p site -f /srv/site/compose.yml up -d --remove-orphans",
			"docker-compose -p site -f /srv/site/compose.yml up -d --remove-orphans",
		]);
	});

	it("says to install Compose when neither way of running it is there", async () => {
		mocks.dockerRequest.mockResolvedValue(listing([withConfig]));
		mocks.runFile.mockImplementation(async (file: string) => {
			if (file === "docker") throw notADockerCommand();
			throw Object.assign(new Error("spawn docker-compose ENOENT"), { code: "ENOENT" });
		});
		await expect(runComposeProjectAction({ project: "site", action: "up" })).rejects.toThrow(/docker-compose-plugin/);
		// Nothing was started through the Engine in its place: `up` applies a configuration the Engine cannot.
		expect(mocks.dockerRequest).toHaveBeenCalledTimes(1);
	});

	it("names the project's files when Compose runs but cannot read them here, without trying docker-compose", async () => {
		mocks.dockerRequest.mockResolvedValue(listing([withConfig]));
		mocks.runFile.mockRejectedValue(Object.assign(new Error("exit 1"), { code: 1, stderr: "no configuration file provided: not found" }));
		await expect(runComposeProjectAction({ project: "site", action: "up" })).rejects.toThrow("/srv/site/compose.yml");
		expect(mocks.runFile).toHaveBeenCalledTimes(1);
	});

	it("says where the configuration is unknown when the containers do not record it", async () => {
		mocks.dockerRequest.mockResolvedValue(listing([container({})]));
		const refusal = await runComposeProjectAction({ project: "site", action: "up" }).catch((error: unknown) => error as Error);
		expect(refusal.message).toBe(composeUnavailableMessage("site", "unknown-config", null));
		expect(refusal.message).toContain("site");
		expect(mocks.runFile).not.toHaveBeenCalled();
	});

	it("ships docker-compose in the image next to Debian's docker.io", () => {
		const dockerfile = readFileSync(join(process.cwd(), "Dockerfile"), "utf8");
		const runtime = dockerfile.slice(dockerfile.indexOf("AS runner"));
		expect(runtime).toMatch(/^\s+docker\.io \\$/m);
		expect(runtime).toMatch(/^\s+docker-compose \\$/m);
	});
});

/* ── S5-13: a cron expression the form can tell is wrong is said and not sent ─────────────────────────── */

describe("S5-13: playbook cron expressions are checked on create and edit", () => {
	it("finds the field that is wrong, and leaves names and special characters to the server", () => {
		expect(cronExpressionProblem("0 3 * * *")).toBeNull();
		expect(cronExpressionProblem("*/5 * * * 1-5")).toBeNull();
		expect(cronExpressionProblem("0 3 * * MON")).toBeNull();
		expect(cronExpressionProblem("0 3 L * *")).toBeNull();
		expect(cronExpressionProblem("0 3 * *")).toEqual({ kind: "fields" });
		expect(cronExpressionProblem("60 * * * *")).toEqual({ kind: "field", field: "minute" });
		expect(cronExpressionProblem("*/0 * * * *")).toEqual({ kind: "field", field: "minute" });
		expect(cronExpressionProblem("0 24 * * *")).toEqual({ kind: "field", field: "hour" });
		expect(cronExpressionProblem("0 3 0 * *")).toEqual({ kind: "field", field: "day" });
		expect(cronExpressionProblem("0 3 * 13 *")).toEqual({ kind: "field", field: "month" });
		expect(cronExpressionProblem("0 3 * * 8")).toEqual({ kind: "field", field: "weekday" });
		expect(cronExpressionProblem("0 3 * * $")).toEqual({ kind: "field", field: "weekday" });
	});

	it("says which field is wrong under the expression and does not send the playbook", async () => {
		const user = userEvent.setup();
		const saved = {
			id: "pb_1", name: "Nightly", description: null, triggerType: "cron" as const, triggerConfig: { expression: "0 3 * * *" },
			steps: [{ id: "s1", name: "Step", type: "run_command" as const, config: { command: "uptime", serverIds: ["srv1"] }, retry: 0, timeoutSec: 60 }],
			chainRetry: 0, enabled: true, nextRunAt: "2026-01-02T03:00:00.000Z", lastTriggeredAt: null, ownerActive: true, createdAt: "2026-01-01T00:00:00.000Z",
		};
		render(createElement(PlaybookForm, { playbook: saved, onClose: vi.fn(), servers: [{ id: "srv1", name: "web", host: "10.0.0.1", enabled: true }], canRun: true }), { locale: "en" });
		const cron = screen.getByLabelText(playbooksEn["playbooksPage.triggerConfig.cron"]!);
		await user.clear(cron);
		await user.type(cron, "0 25 * * *");
		expect(screen.getByTestId("playbook-cron-problem")).toHaveTextContent(
			t(playbooksEn, "playbooksPage.cron.fieldInvalid", { field: playbooksEn["playbooksPage.cron.field.hour"]! }),
		);
		fireEvent.submit(cron.closest("form")!);
		expect(await screen.findByText(playbooksEn["playbooksPage.cron.fixFirst"]!)).toBeInTheDocument();
		expect(mocks.csrfFetch).not.toHaveBeenCalled();

		await user.clear(cron);
		await user.type(cron, "0 4 * * *");
		expect(screen.queryByTestId("playbook-cron-problem")).not.toBeInTheDocument();
		await act(async () => { fireEvent.submit(cron.closest("form")!); });
		await waitFor(() => expect(mocks.csrfFetch).toHaveBeenCalledWith("/api/playbooks/pb_1", expect.objectContaining({ method: "PATCH" })));
	});
});
