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

/* ── S5-P2-4 ─────────────────────────────────────────────────────────────────────────────────────────── */

import { AuditLogClient, auditFilterParams, localInputToIso } from "@/app/audit/audit-client";

const auditRow = (id: string) => ({
	id, actorType: "USER", actorId: "user_1", action: "server.delete", severity: "WARNING",
	detail: { serverId: "srv_1", ip: "203.0.113.7" }, createdAt: new Date("2026-12-01T10:00:00Z"), actor: { username: "admin", displayName: "Admin" },
});

describe("S5-P2-4: the audit log narrows to an incident and exports it without holding it all", () => {
	it("turns the page's local times into the instants the API filters by", () => {
		expect(localInputToIso("")).toBeNull();
		expect(localInputToIso("not a time")).toBeNull();
		expect(localInputToIso("2026-12-01T08:30")).toBe("2026-12-01T00:30:00.000Z");
		const params = auditFilterParams({ severity: "CRITICAL", action: "", search: "  web  ", actorId: "user_1", from: "2026-12-01T08:30", to: "" });
		expect(Object.fromEntries(params)).toEqual({ severity: "CRITICAL", search: "web", actorId: "user_1", from: "2026-12-01T00:30:00.000Z" });
		// The end of a window takes in the whole minute it names: "to 09:15" keeps what happened at 09:15:40.
		const until = auditFilterParams({ severity: "", action: "", search: "", actorId: "", from: "", to: "2026-12-01T09:15" });
		expect(until.get("to")).toBe("2026-12-01T01:15:59.999Z");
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
			await waitFor(() => expect(mocks.csrfFetch).toHaveBeenLastCalledWith(expect.stringContaining(`from=${encodeURIComponent("2026-12-01T00:30:00.000Z")}`)));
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
