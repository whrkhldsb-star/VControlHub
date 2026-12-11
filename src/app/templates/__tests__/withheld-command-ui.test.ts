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
import { screen } from "@testing-library/react";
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
import { TemplateListClient } from "@/app/templates/template-list-client";
import { DeployButton } from "@/app/templates/template-deploy-button";
import type { Template } from "@/app/templates/template-types";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.prisma.$transaction.mockImplementation(async (run: (tx: typeof mocks.prisma) => unknown) => run(mocks.prisma));
});

describe("S5-P2-2: templates say when a command is withheld and who may change them", () => {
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
