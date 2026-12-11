/**
 * OP3 (Wave B): the Shard 2 and Shard 5 (non-AI) UX polish items still open on e73eb0b43.
 *
 * Each block names the item it pins. The code under test runs for real; only what it reaches outside the process
 * (the database, the browser's fetch, the router, the Docker engine and its CLI) is stood in for. Items that were
 * already fixed on that commit keep the tests that came with their fix.
 */
import { createElement } from "react";
import { screen, waitFor } from "@testing-library/react";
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
import { en as templatesEn } from "@/lib/i18n/dictionaries/templates-page";
import { appendTemplatePage, TemplateListClient } from "@/app/templates/template-list-client";
import type { Template } from "@/app/templates/template-types";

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

/* ── S5-5: templates past the first page are reachable ──────────────────────────────────────────────── */

describe("S5-5: the templates list says how many it shows of how many, and loads the rest", () => {
	beforeEach(() => {
		// Every built-in template is seeded already; the list itself holds seven.
		mocks.prisma.commandTemplate.count.mockImplementation(async (args?: { where?: Record<string, unknown> }) =>
			args?.where && Object.keys(args.where).length === 1 && args.where.isBuiltin === true ? 1_000 : 7);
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
