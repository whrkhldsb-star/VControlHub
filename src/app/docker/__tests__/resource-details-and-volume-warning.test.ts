/**
 * OP3 (Wave B): the Shard 2 and Shard 5 (non-AI) UX polish items still open on e73eb0b43.
 *
 * Each block names the item it pins. The code under test runs for real; only what it reaches outside the process
 * (the database, the browser's fetch, the router, the Docker engine and its CLI) is stood in for. Items that were
 * already fixed on that commit keep the tests that came with their fix.
 */
import { createElement } from "react";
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
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { en as dockerEn } from "@/lib/i18n/dictionaries/docker";
import { DockerResourcesPanel } from "@/app/docker/docker-resources-panel";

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
