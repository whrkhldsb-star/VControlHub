/**
 * OP3 (Wave B): the Shard 2 and Shard 5 (non-AI) UX polish items still open on e73eb0b43.
 *
 * Each block names the item it pins. The code under test runs for real; only what it reaches outside the process
 * (the database, the browser's fetch, the router, the Docker engine and its CLI) is stood in for. Items that were
 * already fixed on that commit keep the tests that came with their fix.
 */
import { createElement } from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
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
vi.mock("@/lib/auth/team-scope", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/team-scope")>()),
	assertUserInActorScope: mocks.assertUserInActorScope,
}));
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/rate-limit")>()),
	accountWideLockedUntilAsync: vi.fn(async () => null),
}));
vi.mock("@/lib/auth/login-lockout", () => ({ clearAccountLoginLockoutsAsync: vi.fn() }));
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
import { interpolate } from "@/lib/i18n/core";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { en as commonEn } from "@/lib/i18n/dictionaries/common";
import { en as playbooksEn } from "@/lib/i18n/dictionaries/playbooks-page";
import { playbookHref } from "@/lib/ui/deep-links";
import { playbookCardId, PlaybookListClient, visiblePlaybooks } from "@/app/playbooks/playbook-list-client";
import { PlaybookForm } from "@/app/playbooks/playbook-form";
import { cronExpressionProblem } from "@/lib/scheduled-task/describe-cron";
const searchRoute = await import("@/app/api/search/route");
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
