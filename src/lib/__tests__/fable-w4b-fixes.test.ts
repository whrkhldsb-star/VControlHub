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
import { act, screen, waitFor, within } from "@testing-library/react";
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

import { quickServiceSearchHref } from "@/app/api/search/quick-service-href";
import { buildQuickServiceViewModel, localizeCatalogItem } from "@/app/quick-services/quick-services-shared";
import { GlobalSearch, isPaletteShortcutSuppressed, PALETTE_SHORTCUT_IGNORE_SELECTOR } from "@/components/global-search";
import { SnippetList } from "@/app/snippets/snippet-list-client";
import { TemplateListClient } from "@/app/templates/template-list-client";
import { DeployButton } from "@/app/templates/template-deploy-button";
import type { Template } from "@/app/templates/template-types";
import { canMutateSnippet, snippetCanManageAll } from "@/lib/snippet/permissions";
import { canMutateTemplate, serializeTemplateForViewer, templateActorFor } from "@/lib/command-template/visibility";
import { listTemplatePage, renderCommand as serviceRenderCommand } from "@/lib/command-template/service";
import { renderCommand } from "@/lib/command-template/render";
import { SERVICE_CATALOG } from "@/lib/quick-service/catalog";
import { zh as quickServicesZh, en as quickServicesEn } from "@/lib/i18n/dictionaries/quick-services";
import { makeT } from "@/lib/i18n/make-t";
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

describe("S5-P2-1 (polish): a quick service hit opens the page filtered to it, on the tab that lists it", () => {
	it("links installed apps to the installed tab of their server, built-in ones to the store, others to the community tab", () => {
		expect(quickServiceSearchHref({ tab: "installed", slug: "halo", name: "Halo Blog", serverId: "srv_1" })).toBe("/quick-services?tab=installed&q=halo&server=srv_1");
		expect(quickServiceSearchHref({ tab: "store", slug: "halo", name: "Halo Blog" })).toBe("/quick-services?q=halo");
		expect(quickServiceSearchHref({ tab: "community", slug: "ls-heimdall", name: "Heimdall" })).toBe("/quick-services?tab=community&q=Heimdall");
	});

	it("finds every built-in app with the page's own filter, in both languages", () => {
		const translate = (locale: "zh" | "en") => (key: string) => makeT({ zh: quickServicesZh, en: quickServicesEn })(key, locale);
		for (const locale of ["zh", "en"] as const) {
			const catalog = SERVICE_CATALOG.map((item) => localizeCatalogItem({ ...item, status: "available" } as never, translate(locale)));
			for (const item of SERVICE_CATALOG) {
				const query = new URL(quickServiceSearchHref({ tab: "store", slug: item.slug, name: item.name }), "http://x").searchParams.get("q")!;
				const listed = Object.values(buildQuickServiceViewModel(catalog as never, [], "store", query).grouped).flat() as Array<{ slug: string }>;
				expect(listed.map((row) => row.slug), `${locale} ${item.slug} by "${query}"`).toContain(item.slug);
			}
		}
	});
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

describe("S5-P2-2: templates say when a command is withheld and who may change them", () => {
	const row = {
		id: "tpl_1", name: "Deploy", description: null, command: "deploy {{env}}", rollbackCommand: "rollback {{env}}",
		variables: ["env"], tags: [], isBuiltin: false, createdById: "author", createdAt: new Date("2026-01-01T00:00:00Z"), creator: null,
	};
	const operator = { userId: "reader", roles: ["operator" as const], permissions: ["command:read" as const, "command:create" as const] };

	it("blanks another author's command for a reader who approves no commands, and says so", () => {
		const view = serializeTemplateForViewer(row, operator);
		expect(view).toMatchObject({ command: "", rollbackCommand: null, bodyHidden: true, canEdit: false });
		const author = serializeTemplateForViewer(row, { ...operator, userId: "author" });
		expect(author).toMatchObject({ command: "deploy {{env}}", bodyHidden: false, canEdit: true });
		// A command approver reads it; a customer administrator (deploy:manage + command:approve) may also change it.
		const approver = serializeTemplateForViewer(row, { ...operator, permissions: [...operator.permissions, "command:approve", "deploy:manage"] });
		expect(approver).toMatchObject({ bodyHidden: false, canEdit: true });
		// Without command:create nothing is changed, whatever the authorship.
		expect(serializeTemplateForViewer(row, { userId: "author", roles: [], permissions: ["command:read"] }).canEdit).toBe(false);
		expect(serializeTemplateForViewer({ ...row, isBuiltin: true }, { ...operator, permissions: [...operator.permissions, "command:approve", "deploy:manage"] })).toMatchObject({ canEdit: false, bodyHidden: false });
	});

	it("uses one rule for the list and for the service's refusal", () => {
		expect(canMutateTemplate({ isBuiltin: false, createdById: "a" }, { userId: "a" })).toBe(true);
		expect(canMutateTemplate({ isBuiltin: false, createdById: "a" }, { userId: "b" })).toBe(false);
		expect(canMutateTemplate({ isBuiltin: false, createdById: null }, { userId: "b" })).toBe(false);
		expect(canMutateTemplate({ isBuiltin: false, createdById: null }, { userId: "b", canManageAll: true })).toBe(true);
		expect(canMutateTemplate({ isBuiltin: true, createdById: "a" }, { userId: "a", canManageAll: true })).toBe(false);
		expect(templateActorFor({ userId: "x", roles: [], permissions: ["deploy:manage"] }).canManageAll).toBe(false);
	});

	it("says when the list stops at its limit", async () => {
		mocks.prisma.commandTemplate.count.mockResolvedValue(10_000);
		mocks.prisma.commandTemplate.findMany.mockResolvedValue(Array.from({ length: 4 }, (_, i) => ({ ...row, id: `t${i}` })));
		const page = await listTemplatePage({ userId: "u", roles: ["admin"], currentTeamId: null }, 3);
		expect(page).toMatchObject({ truncated: true, limit: 3 });
		expect(page.rows).toHaveLength(3);
		expect(mocks.prisma.commandTemplate.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 4 }));
		mocks.prisma.commandTemplate.findMany.mockResolvedValue([row]);
		expect((await listTemplatePage({ userId: "u", roles: ["admin"], currentTeamId: null }, 3)).truncated).toBe(false);
		// The deploy preview renders with the same function the service runs.
		expect(serviceRenderCommand).toBe(renderCommand);
	});

	const listed: Template = {
		id: "tpl_hidden", name: "Theirs", description: null, command: "", rollbackCommand: null, variables: [], tags: [],
		isBuiltin: false, createdAt: "2026-01-01T00:00:00.000Z", creator: null, bodyHidden: true, canEdit: false,
	};

	it("shows a withheld command as such, offers no Edit or Delete on it, and warns of a cut list", () => {
		render(createElement(TemplateListClient, { templates: [listed], servers: [], canCreate: true, truncated: true, listLimit: 200, listTotal: 450 }), { locale: "en" });
		expect(screen.getByTestId("template-body-hidden")).toHaveTextContent("Command hidden: visible to its author and command approvers");
		expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
		// How many of how many, and the way to the rest (S5-5: the list used to stop at 200 for good).
		expect(screen.getByText(/Showing 1 of 450 templates/)).toBeInTheDocument();
		expect(screen.getByTestId("templates-load-more")).toHaveTextContent("Load more");
	});

	const deployable: Template = {
		id: "tpl_deploy", name: "Restart", description: null, command: "systemctl restart {{service}}", rollbackCommand: "systemctl stop {{service}}",
		variables: ["service"], tags: [], isBuiltin: false, createdAt: "2026-01-01T00:00:00.000Z", creator: null,
	};
	const servers = Array.from({ length: 12 }, (_, i) => ({ id: `srv_${i}`, name: i < 3 ? `db-${i}` : `web-${i}`, enabled: true }));

	it("filters and selects the targets, and shows the command it will send", async () => {
		const user = userEvent.setup();
		const onDeploy = vi.fn(async () => true);
		render(createElement(DeployButton, { template: deployable, servers, onDeploy, loading: false }), { locale: "en" });
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await user.type(screen.getByLabelText("Variable service"), "nginx");
		expect(screen.getByTestId("template-deploy-preview")).toHaveTextContent("systemctl restart nginx");
		expect(screen.getByText("systemctl stop nginx")).toBeInTheDocument();
		await user.type(screen.getByRole("searchbox", { name: "Filter servers" }), "db");
		expect(screen.getAllByRole("checkbox")).toHaveLength(3);
		await user.click(screen.getByRole("button", { name: "Select all listed" }));
		expect(screen.getByText("3 servers selected")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Submit deployment" }));
		expect(onDeploy).toHaveBeenCalledWith(deployable, ["srv_0", "srv_1", "srv_2"], { service: "nginx" });
	});

	it("says a missing permission, not an empty fleet, when the reader cannot list servers", async () => {
		const user = userEvent.setup();
		render(createElement(DeployButton, { template: deployable, servers: [], canReadServers: false, onDeploy: vi.fn(), loading: false }), { locale: "en" });
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		expect(screen.getByTestId("template-deploy-no-permission")).toHaveTextContent("permission to view servers");
		expect(screen.queryByText("There is no enabled server to deploy to")).not.toBeInTheDocument();
	});

	it("shows no preview of a withheld command", async () => {
		const user = userEvent.setup();
		render(createElement(DeployButton, { template: { ...deployable, command: "", rollbackCommand: null, bodyHidden: true }, servers, onDeploy: vi.fn(), loading: false }), { locale: "en" });
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		expect(screen.queryByTestId("template-deploy-preview")).not.toBeInTheDocument();
		expect(screen.getByText(/The command is hidden from you/)).toBeInTheDocument();
	});
});

/* ── S5-P2-4 ─────────────────────────────────────────────────────────────────────────────────────────── */

import { AuditLogClient, auditFilterParams, localInputToIso } from "@/app/audit/audit-client";
import { AUDIT_DETAIL_SEARCH_KEYS, AUDIT_EXPORT_MAX_ROWS, HIGH_RISK_AUDIT_ACTIONS, listAuditLogs, prepareAuditExport } from "@/lib/audit/service";
import { AUDIT_EXPORT_MAX_ROWS as AUDIT_EXPORT_CAP_FOR_PAGES, auditFilterQuerySchema } from "@/lib/audit/filters";

const auditRow = (id: string) => ({
	id, actorType: "USER", actorId: "user_1", action: "server.delete", severity: "WARNING",
	detail: { serverId: "srv_1", ip: "203.0.113.7" }, createdAt: new Date("2026-12-01T10:00:00Z"), actor: { username: "admin", displayName: "Admin" },
});

describe("S5-P2-4: the audit log narrows to an incident and exports it without holding it all", () => {
	it("bounds the list by time and actor, and searches the details an incident starts from", async () => {
		mocks.prisma.auditLog.findMany.mockResolvedValue([]);
		mocks.prisma.auditLog.count.mockResolvedValue(0);
		const from = new Date("2026-12-01T00:00:00Z");
		const to = new Date("2026-12-02T00:00:00Z");
		await listAuditLogs({ from, to, actorId: "user_9", search: "203.0.113.7" });
		const { where } = mocks.prisma.auditLog.findMany.mock.calls[0]![0];
		expect(where.AND).toEqual(expect.arrayContaining([{ actorId: "user_9" }, { createdAt: { gte: from, lte: to } }]));
		const search = (where.AND as Array<{ OR?: unknown[] }>).find((clause) => clause.OR)!.OR!;
		for (const key of ["ip", "serverName", "fileName", "relativePath", "containerName"]) {
			expect(AUDIT_DETAIL_SEARCH_KEYS).toContain(key);
			expect(search).toContainEqual({ detail: { path: [key], string_contains: "203.0.113.7", mode: "insensitive" } });
		}
	});

	it("reads the window from the query string as instants, and rejects a date it cannot read", () => {
		const parsed = auditFilterQuerySchema.parse({ from: "2026-12-01T08:00:00.000Z", actorId: "user_1" });
		expect(parsed.from).toEqual(new Date("2026-12-01T08:00:00.000Z"));
		expect(auditFilterQuerySchema.safeParse({ to: "yesterday-ish" }).success).toBe(false);
		// The page names the cap from the same constant the service enforces.
		expect(AUDIT_EXPORT_CAP_FOR_PAGES).toBe(AUDIT_EXPORT_MAX_ROWS);
	});

	it("counts a full export as high-risk, and finds it under the export filter too", async () => {
		expect(HIGH_RISK_AUDIT_ACTIONS).toContain("system.export.full");
		mocks.prisma.auditLog.findMany.mockResolvedValue([]);
		mocks.prisma.auditLog.count.mockResolvedValue(0);
		await listAuditLogs({ action: "system.export" });
		expect(mocks.prisma.auditLog.findMany.mock.calls[0]![0].where).toEqual({ OR: [{ action: "system.export" }, { action: { startsWith: "system.export." } }] });
	});

	it("takes the snapshot as ids only, then reads each batch of entries when the response asks for it", async () => {
		const keys = Array.from({ length: 2_500 }, (_, i) => ({ id: `a${String(2_500 - i).padStart(5, "0")}`, createdAt: new Date("2026-12-01T10:00:00Z") }));
		mocks.prisma.auditLog.findMany.mockResolvedValueOnce(keys);
		const result = await prepareAuditExport({ session: { userId: "admin", roles: ["admin"], currentTeamId: null } });
		expect(result).toMatchObject({ truncated: false, count: 2_500 });
		expect(mocks.prisma.auditLog.findMany).toHaveBeenCalledTimes(1);
		expect(mocks.prisma.auditLog.findMany.mock.calls[0]![0]).toMatchObject({ select: { id: true, createdAt: true } });
		expect(mocks.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "RepeatableRead" }));

		mocks.prisma.auditLog.findMany.mockImplementation(async ({ where }: { where: { AND: Array<{ id?: { in: string[] } }> } }) => where.AND[1]!.id!.in.map(auditRow));
		const sizes: number[] = [];
		const seen = new Set<string>();
		for await (const batch of result.batches) {
			sizes.push(batch.length);
			for (const entry of batch) seen.add(entry.id);
			// One batch of details at a time: the next is read only when the stream asks for it.
			expect(mocks.prisma.auditLog.findMany).toHaveBeenCalledTimes(1 + sizes.length);
		}
		expect(sizes).toEqual([1_000, 1_000, 500]);
		expect(seen.size).toBe(2_500);
		const batchQuery = mocks.prisma.auditLog.findMany.mock.calls[1]![0];
		expect(batchQuery).toMatchObject({ include: { actor: { select: { username: true, displayName: true } } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
		expect(batchQuery.where.AND[1].id.in[0]).toBe("a02500");
	});

	it("turns the page's local times into the instants the API filters by", () => {
		expect(localInputToIso("")).toBeNull();
		expect(localInputToIso("not a time")).toBeNull();
		expect(localInputToIso("2026-12-01T08:30")).toBe(new Date("2026-12-01T08:30").toISOString());
		const params = auditFilterParams({ severity: "CRITICAL", action: "", search: "  web  ", actorId: "user_1", from: "2026-12-01T08:30", to: "" });
		expect(Object.fromEntries(params)).toEqual({ severity: "CRITICAL", search: "web", actorId: "user_1", from: new Date("2026-12-01T08:30").toISOString() });
		// The end of a window takes in the whole minute it names: "to 09:15" keeps what happened at 09:15:40.
		const until = auditFilterParams({ severity: "", action: "", search: "", actorId: "", from: "", to: "2026-12-01T09:15" });
		expect(until.get("to")).toBe(new Date(new Date("2026-12-01T09:15").getTime() + 59_999).toISOString());
	});

	const listResponse = { logs: [{ ...auditRow("audit_1"), createdAt: "2026-12-01T10:00:00.000Z" }], total: 1, page: 1, pageSize: 50, totalPages: 1 };

	it("keeps the page when an export is refused, says why beside the button, and is busy meanwhile", async () => {
		const user = userEvent.setup();
		const open = vi.spyOn(window, "open").mockImplementation(() => null);
		let answer: (response: Response) => void = () => undefined;
		mocks.csrfFetch.mockImplementation(async (url: string) => (String(url).startsWith("/api/audit/export")
			? new Promise<Response>((resolve) => { answer = resolve; })
			: listResponse));
		try {
			render(createElement(AuditLogClient), { locale: "en" });
			await screen.findAllByText("Admin");
			await user.click(screen.getByRole("button", { name: "Export CSV" }));
			expect(await screen.findByRole("button", { name: /Exporting/ })).toBeDisabled();
			answer(new Response(JSON.stringify({ code: "RATE_LIMITED", message: "Too many requests, try again in a moment", error: "Too many requests, try again in a moment" }), { status: 429, headers: { "content-type": "application/json" } }));
			expect(await screen.findByTestId("audit-export-notice")).toHaveTextContent("Too many requests, try again in a moment");
			// Still the audit page, its list in place: window.open(…, "_self") replaced it with the refusal's JSON.
			expect(open).not.toHaveBeenCalled();
			expect(screen.getAllByText("Admin").length).toBeGreaterThan(0);
			expect(screen.getByRole("button", { name: "Export CSV" })).toBeEnabled();
			expect(screen.getByText("One export holds at most the newest 50,000 entries.")).toBeInTheDocument();
		} finally {
			open.mockRestore();
		}
	});

	it("warns when the export was cut at the cap", async () => {
		const user = userEvent.setup();
		const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
		URL.createObjectURL = vi.fn(() => "blob:audit");
		URL.revokeObjectURL = vi.fn();
		mocks.csrfFetch.mockImplementation(async (url: string) => (String(url).startsWith("/api/audit/export")
			? new Response("t,a\n", { status: 200, headers: { "content-type": "text/csv", "x-audit-export-truncated": "true", "content-disposition": 'attachment; filename="audit-export-2026-12-09.csv"' } })
			: listResponse));
		try {
			render(createElement(AuditLogClient), { locale: "en" });
			await screen.findAllByText("Admin");
			await user.click(screen.getByRole("button", { name: "Export CSV" }));
			expect(await screen.findByTestId("audit-export-notice")).toHaveTextContent("The export was cut off: it holds only the newest 50,000 entries.");
			expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
		} finally {
			URL.createObjectURL = original.create;
			URL.revokeObjectURL = original.revoke;
		}
	});

	it("narrows the list to one actor from an entry, and to a time window", async () => {
		const user = userEvent.setup();
		window.history.replaceState({}, "", "/audit");
		mocks.csrfFetch.mockResolvedValue(listResponse);
		try {
			render(createElement(AuditLogClient), { locale: "en" });
			await screen.findAllByText("Admin");
			await user.click(screen.getAllByRole("button", { name: "View the whole record" })[0]!);
			await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Only this actor" }));
			await waitFor(() => expect(mocks.csrfFetch).toHaveBeenLastCalledWith(expect.stringContaining("actorId=user_1")));
			expect(screen.getByRole("button", { name: "Clear the actor filter: Admin" })).toHaveTextContent("Actor: Admin");
			fireChange(screen.getByLabelText("From"), "2026-12-01T08:30");
			await waitFor(() => expect(mocks.csrfFetch).toHaveBeenLastCalledWith(expect.stringContaining(`from=${encodeURIComponent(new Date("2026-12-01T08:30").toISOString())}`)));
		} finally {
			window.history.replaceState({}, "", "/");
		}
	});
});

/** A controlled input's change, for values user-event cannot type (datetime-local). */
function fireChange(element: HTMLElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
	act(() => {
		setter.call(element, value);
		element.dispatchEvent(new Event("input", { bubbles: true }));
		element.dispatchEvent(new Event("change", { bubbles: true }));
	});
}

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

/* ── S5-P2-7 ─────────────────────────────────────────────────────────────────────────────────────────── */

import { verifyExportStepUp } from "@/lib/system/export-step-up";
import { SystemConfigSection } from "@/app/settings/system-config-section";
import { AuthError, RateLimitError } from "@/lib/errors";

describe("S5-P2-7: a full-secrets export takes the current password again", () => {
	const admin = { userId: `w4b-admin-${Date.now()}`, username: "root", roles: ["admin" as const], mustChangePassword: false, currentTeamId: null };

	it("checks the password of the signed-in account, refuses a stale or disabled one, and bounds the guesses", async () => {
		mocks.prisma.user.findUnique.mockResolvedValue({ passwordHash: "hash", sessionEpoch: 2, status: "ACTIVE" });
		mocks.verifyPassword.mockResolvedValueOnce(true);
		expect(await verifyExportStepUp(admin as never, "right")).toBe(true);
		expect(mocks.bindingCheck).toHaveBeenCalledWith(admin, expect.objectContaining({ passwordHash: "hash", sessionEpoch: 2 }));
		mocks.verifyPassword.mockResolvedValue(false);
		let refusal: unknown = null;
		for (let attempt = 0; attempt < 10 && !refusal; attempt++) {
			try {
				expect(await verifyExportStepUp(admin as never, "wrong")).toBe(false);
			} catch (error) {
				refusal = error;
			}
		}
		// Wrong guesses share the account's security-challenge budget: the export is no password oracle.
		expect(refusal).toBeInstanceOf(RateLimitError);
		mocks.prisma.user.findUnique.mockResolvedValue({ passwordHash: "hash", sessionEpoch: 2, status: "DISABLED" });
		await expect(verifyExportStepUp({ ...admin, userId: "other" } as never, "right")).rejects.toBeInstanceOf(AuthError);
	});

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

/* ── S5-P2-8 ─────────────────────────────────────────────────────────────────────────────────────────── */

import { accountWideLockedUntilAsync, clearAccountLoginLockoutsAsync, isAccountLockedAsync, recordLoginFailureAsync } from "@/lib/rate-limit";

describe("S5-P2-8: an administrator can lift a sign-in lockout", () => {
	beforeEach(() => {
		mocks.prisma.setting.findMany.mockResolvedValue([]);
		mocks.prisma.setting.findUnique.mockResolvedValue(null);
	});

	it("lifts the account-wide lockout at once, and an address's own when it is next read", async () => {
		const name = `w4b-locked-${Date.now()}`;
		// The owner mistyped from their own address until it was locked…
		let own = await recordLoginFailureAsync(name, "192.0.2.10");
		for (let i = 0; i < 20 && own.scope !== "client"; i++) own = await recordLoginFailureAsync(name, "192.0.2.10");
		expect(own.scope).toBe("client");
		// …and guesses from many addresses locked the account for everyone.
		let wide = own;
		for (let i = 0; i < 200 && wide.scope !== "account"; i++) wide = await recordLoginFailureAsync(name, `198.51.100.${i % 250}`);
		expect(wide.scope).toBe("account");
		expect(await isAccountLockedAsync(name, "203.0.113.5")).toMatchObject({ locked: true, scope: "account" });
		expect(await accountWideLockedUntilAsync(name)).toBeGreaterThan(Date.now());

		await clearAccountLoginLockoutsAsync(name);

		expect(await accountWideLockedUntilAsync(name)).toBeNull();
		expect(await isAccountLockedAsync(name, "203.0.113.5")).toMatchObject({ locked: false });
		// The owner's own address is free again too, though the store cannot list it.
		expect(await isAccountLockedAsync(name, "192.0.2.10")).toMatchObject({ locked: false });
		// Failures after the unlock count from the start.
		expect(await recordLoginFailureAsync(name, "192.0.2.10")).toMatchObject({ locked: false, failCount: 1 });
	});
});

/* ── S2-P2-11 ────────────────────────────────────────────────────────────────────────────────────────── */

import { generateStrongPassword } from "@/lib/user/generate-password";
import { UserManagementClient } from "@/app/users/users-client";

describe("S2-P2-11: a temporary password is generated, shown and copied, not typed blind", () => {
	const SPECIAL_CHARS = /[!@#$%^&*()_\-+=[\]{};:'",.<>/?\\|`~]/;

	it("generates passwords that pass any policy, without look-alike characters", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 200; i++) {
			const password = generateStrongPassword(i % 2 ? 24 : 8);
			seen.add(password);
			expect(password.length).toBeGreaterThanOrEqual(i % 2 ? 24 : 16);
			expect(password).toMatch(/[a-z]/);
			expect(password).toMatch(/[A-Z]/);
			expect(password).toMatch(/[0-9]/);
			expect(password).toMatch(SPECIAL_CHARS);
			expect(password).not.toMatch(/[lIO01]/);
		}
		expect(seen.size).toBe(200);
		expect(generateStrongPassword(500)).toHaveLength(128);
	});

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
