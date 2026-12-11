import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { csrfFetchMock, addToastMock } = vi.hoisted(() => ({ csrfFetchMock: vi.fn(), addToastMock: vi.fn() }));
vi.mock("@/lib/auth/csrf-client", () => ({ csrfFetch: csrfFetchMock }));
vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/components/toast-provider", () => ({ useToast: () => ({ addToast: addToastMock }) }));
// The edit form's unsaved-changes guard intercepts navigation through the router.
vi.mock("next/navigation", async (importOriginal) => ({
	...(await importOriginal<typeof import("next/navigation")>()),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

import { CostPageClient } from "../cost-page-client";
import { changedBudgetFields } from "../cost-budget-panel";
import { ApiError } from "@/lib/http/api-client-error";
import { SessionGateProvider, gateFromRoles } from "@/lib/auth/session-context";

describe("CostPageClient budgets", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		window.sessionStorage.clear();
		csrfFetchMock.mockResolvedValue(new Response(JSON.stringify({ checked: 1, triggered: 0 }), { status: 200 }));
	});

	it("draws positive charges and negative adjustments inside the trend viewport", () => {
		const initialSnapshots = ["10.00", "-10.00"].map((totalAmount, i) => ({ totalAmount,
			snapshotDate: "2026-06-0" + (i + 1), byCategory: { storage: totalAmount, vps: "0.00", bandwidth: "0.00", other: "0.00" }, entryCount: 1 }));
		const { container } = render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null}
			initialEntries={[]} initialSnapshots={initialSnapshots} initialBudgets={[]} initialBillingAccounts={[]} canRead canManage availableCurrencies={["CNY"]} />);
		const points = Array.from(container.querySelectorAll("svg circle[cy]")).filter(point => point.querySelector("title"));
		expect(points).toHaveLength(2);
		expect(points.map(point => Number(point.getAttribute("cy"))).sort((a,b) => a-b)).toEqual([5, 75]);
	});

	it("renders budget progress and supports manual alert check", async () => {
		const user = userEvent.setup();
		render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]} initialSnapshots={[]}
			initialBudgets={[{ id: "budget-1", category: "vps", name: "Production VPS", limitAmount: "100.00", currency: "CNY", period: "monthly", alertThresholdPercent: 80, enabled: true, usageAmount: "85.00", usagePercent: 85, usageStatus: "threshold" as const, periodStart: "2026-06-01", periodEnd: "2026-06-30", otherCurrencyUsage: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }]}
			initialBillingAccounts={[]}
			canRead canManage availableCurrencies={["CNY"]} />);
		expect(screen.getByText("Production VPS")).toBeInTheDocument();
		expect(screen.getByText("85.0%")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "costPage.budget.check" }));
		expect(csrfFetchMock).toHaveBeenCalledWith("/api/cost/budgets/check", expect.objectContaining({ method: "POST", expectedTeamId: null }));
	});

	it.each([false, true])("keeps a newer budget draft while the previous one is saving (remount: %s)", async remount => {
		// The fields stay editable while saving; clearing them on success threw
		// away a draft that had not been submitted.
		const user = userEvent.setup();
		let finish!: () => void;
		csrfFetchMock.mockImplementation((url: string, init?: RequestInit) => {
			if (url === "/api/cost/budgets" && init?.method === "POST") return new Promise((resolve) => { finish = () => resolve({}); });
			return Promise.resolve({ budgets: [] });
		});
		const mount = () => render(<CostPageClient userId="pending-save-user" initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]} initialSnapshots={[]}
			initialBudgets={[]} initialBillingAccounts={[]} canRead canManage availableCurrencies={["CNY"]} />);
		let view = mount();
		const name = screen.getByRole("textbox", { name: "costPage.budget.name" });
		const limit = screen.getByRole("textbox", { name: "costPage.budget.limit" });
		await user.type(name, "First budget");
		await user.type(limit, "100");
		await user.click(within(name.closest("form")!).getByRole("button", { name: "costPage.budget.create" }));
		if (remount) { view.unmount(); view = mount(); }
		const nextName = screen.getByLabelText("costPage.budget.name"), nextLimit = screen.getByLabelText("costPage.budget.limit");
		await user.clear(nextName); await user.type(nextName, "Next draft");
		await user.clear(nextLimit); await user.type(nextLimit, "200");
		await act(async () => finish());
		await waitFor(() => expect(addToastMock).toHaveBeenCalledWith("success", "costPage.budget.created"));
		expect(nextName).toHaveValue("Next draft"); expect(nextLimit).toHaveValue("200");
		view.unmount(); mount();
		expect(screen.getByLabelText("costPage.budget.name")).toHaveValue("Next draft");
		expect(screen.getByLabelText("costPage.budget.limit")).toHaveValue("200");
	});

	it("labels every budget field, and says in the form what is missing or refused", async () => {
		// The fields had placeholders for labels (the threshold showed a bare "80"), an empty name or limit made
		// the button do nothing, and a refusal went to a toast.
		const user = userEvent.setup();
		csrfFetchMock.mockImplementation((url: string, init?: RequestInit) =>
			url === "/api/cost/budgets" && init?.method === "POST" ? Promise.reject(new Error("Budget limit must be greater than zero")) : Promise.resolve({ budgets: [] }));
		render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]} initialSnapshots={[]}
			initialBudgets={[]} initialBillingAccounts={[]} canRead canManage availableCurrencies={["CNY"]} />);
		for (const field of ["name", "category", "limit", "currency", "period", "alertThreshold"]) {
			expect(screen.getByText(`costPage.budget.${field}`, { selector: "label" })).toBeInTheDocument();
		}
		const name = screen.getByLabelText("costPage.budget.name");
		const form = name.closest("form")!;
		// The currency reads as on the rest of the page, not as a bare code.
		expect(within(form).getByRole("option", { name: "costPage.currency.CNY" })).toBeInTheDocument();

		await user.click(within(form).getByRole("button", { name: "costPage.budget.create" }));
		expect(within(form).getByRole("alert")).toHaveTextContent("costPage.budget.error.nameRequired");
		expect(csrfFetchMock).not.toHaveBeenCalledWith("/api/cost/budgets", expect.objectContaining({ method: "POST" }));

		await user.type(name, "Production");
		expect(within(form).queryByRole("alert")).not.toBeInTheDocument();
		await user.type(screen.getByLabelText("costPage.budget.limit"), "0");
		await user.click(within(form).getByRole("button", { name: "costPage.budget.create" }));
		expect(await within(form).findByRole("alert")).toHaveTextContent("Budget limit must be greater than zero");
		expect(addToastMock).not.toHaveBeenCalledWith("error", expect.anything());
		expect(name).toHaveValue("Production");
	});

	it("shows a refused budget deletion in the dialog that asked", async () => {
		const user = userEvent.setup();
		csrfFetchMock.mockImplementation((_url: string, init?: RequestInit) =>
			init?.method === "DELETE" ? Promise.reject(new Error("Budget is locked")) : Promise.resolve({ budgets: [] }));
		render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]} initialSnapshots={[]}
			initialBudgets={[{ id: "budget-1", category: "vps", name: "Production VPS", limitAmount: "100.00", currency: "CNY", period: "monthly", alertThresholdPercent: 80, enabled: true, usageAmount: "0.00", usagePercent: 0, usageStatus: "within" as const, otherCurrencyUsage: [] } as never]}
			initialBillingAccounts={[]} canRead canManage availableCurrencies={["CNY"]} />);
		await user.click(screen.getByRole("button", { name: "costPage.budget.delete" }));
		const dialog = screen.getByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "costPage.budget.deleteConfirmBtn" }));
		expect(await within(dialog).findByText("Budget is locked")).toBeInTheDocument();
		expect(addToastMock).not.toHaveBeenCalledWith("error", expect.anything());
	});

	it("reloads the budgets when the page refreshes its costs", async () => {
		// A new cost changed what the budget used, but the card kept the
		// page-load figure; even the page's Refresh did not touch it.
		const user = userEvent.setup();
		const budget = { id: "budget-1", category: "vps", name: "Production VPS", limitAmount: "100.00", currency: "CNY", period: "monthly", alertThresholdPercent: 80, enabled: true, usageAmount: "0.00", usagePercent: 0, usageStatus: "within" as const, periodStart: "2026-06-01", periodEnd: "2026-06-30", otherCurrencyUsage: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
		csrfFetchMock.mockImplementation((url: string) => {
			if (url === "/api/cost/budgets") return Promise.resolve({ budgets: [{ ...budget, usageAmount: "90.00", usagePercent: 90, usageStatus: "threshold" }] });
			return Promise.resolve({ summary: null, entries: [], snapshots: [] });
		});
		render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]} initialSnapshots={[]}
			initialBudgets={[budget as never]} initialBillingAccounts={[]} canRead canManage availableCurrencies={["CNY"]} />);
		expect(screen.getByText("0.0%")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "costPage.actions.refresh" }));
		expect(await screen.findByText("90.0%")).toBeInTheDocument();
	});
});

describe("CostPageClient budget changes", () => {
	const budget = { id: "budget-1", category: "vps" as const, name: "Production VPS", limitAmount: "100.00", currency: "CNY" as const, period: "monthly" as const, alertThresholdPercent: 80, enabled: true, usageAmount: "85.00", usagePercent: 85, usageStatus: "threshold" as const, periodStart: "2026-06-01", periodEnd: "2026-06-30", otherCurrencyUsage: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
	const renderPage = (budgets = [budget]) => render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]} initialSnapshots={[]}
		initialBudgets={budgets} initialBillingAccounts={[]} canRead canManage availableCurrencies={["CNY", "USD"]} />);

	beforeEach(() => {
		vi.clearAllMocks();
		window.sessionStorage.clear();
		csrfFetchMock.mockResolvedValue({ budgets: [budget] });
	});

	it("sends only what changed", () => {
		const form = { name: "Production VPS", category: "vps" as const, limitAmount: "100", currency: "CNY" as const, period: "monthly", alertThresholdPercent: 80 };
		// "100" and "100.00" are the same limit.
		expect(changedBudgetFields(budget, form)).toEqual({});
		expect(changedBudgetFields(budget, { ...form, limitAmount: " 150 ", alertThresholdPercent: 90 })).toEqual({ limitAmount: "150", alertThresholdPercent: 90 });
		expect(changedBudgetFields(budget, { ...form, name: "Prod", period: "yearly" })).toEqual({ name: "Prod", period: "yearly" });
	});

	it.each(["create", "edit"])("restores a %s draft after a scope mismatch only for its original customer and user", async action => {
		const user = userEvent.setup();
		const mount = (team: string | null, userId = "admin-a") => render(<SessionGateProvider value={gateFromRoles(["admin"], undefined, team)}>
			<CostPageClient userId={userId} initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]} initialSnapshots={[]}
				initialBudgets={[budget]} initialBillingAccounts={[]} canRead canManage availableCurrencies={["CNY", "USD"]} />
		</SessionGateProvider>);
		const name = () => screen.getByLabelText("costPage.budget.name");
		const limit = () => screen.getByLabelText("costPage.budget.limit");
		const save = () => screen.getByRole("button", { name: action === "edit" ? "costPage.saveChanges" : "costPage.budget.create" });
		let view = mount("__ALL__");
		if (action === "edit") await user.click(screen.getByRole("button", { name: "costPage.edit" }));
		else await user.type(name(), "Customer budget");
		await user.clear(limit()); await user.type(limit(), "175");
		await user.selectOptions(screen.getByLabelText("costPage.budget.currency"), "USD");
		csrfFetchMock.mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "The selected customer changed." }));
		await user.click(save());
		expect(await screen.findByRole("alert")).toHaveTextContent("The selected customer changed.");
		view.unmount();
		for (const [team, account] of [[null, "admin-a"], ["__ALL__", "admin-b"]] as const) {
			view = mount(team, account);
			expect(name()).toHaveValue(""); expect(limit()).toHaveValue("");
			expect(screen.queryByRole("heading", { name: "costPage.budget.editTitle" })).not.toBeInTheDocument();
			view.unmount();
		}
		view = mount("__ALL__");
		expect(name()).toHaveValue(action === "edit" ? budget.name : "Customer budget");
		expect(limit()).toHaveValue("175");
		expect(screen.getByLabelText("costPage.budget.currency")).toHaveValue("USD");
		if (action === "edit") {
			await user.click(save());
			expect(csrfFetchMock).toHaveBeenCalledWith(`/api/cost/budgets/${budget.id}`, expect.objectContaining({ method: "PATCH", expectedTeamId: "__ALL__",
				body: JSON.stringify({ limitAmount: "175", currency: "USD" }) }));
		} else {
			await user.click(within(name().closest("form")!).getByRole("button", { name: "common.cancel" }));
			await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "common.unsaved.discard" }));
		}
		view.unmount(); mount("__ALL__");
		expect(limit()).toHaveValue(""); expect(name()).toHaveValue("");
	});

	it("clears a persisted draft only after confirming Discard to follow a link", async () => {
		const user = userEvent.setup();
		const mount = () => render(<><a href="/audit">Audit log</a>
			<CostPageClient userId="admin-a" initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]} initialSnapshots={[]}
				initialBudgets={[budget]} initialBillingAccounts={[]} canRead canManage availableCurrencies={["CNY"]} /></>);
		let view = mount();
		await user.type(screen.getByLabelText("costPage.budget.name"), "Temporary");
		await user.click(screen.getByRole("link", { name: "Audit log" }));
		await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "common.unsaved.stay" }));
		view.unmount(); view = mount();
		expect(screen.getByLabelText("costPage.budget.name")).toHaveValue("Temporary");
		await user.click(screen.getByRole("link", { name: "Audit log" }));
		await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "common.unsaved.discard" }));
		view.unmount(); mount();
		expect(screen.getByLabelText("costPage.budget.name")).toHaveValue("");
	});

	it.each(["create", "edit", "delete"])("keeps the %s intent and draft when another tab changes customer", async action => {
		const user = userEvent.setup(), first = action === "edit" ? null : "team_a";
		const page = (team: string | null) => <SessionGateProvider value={gateFromRoles(["admin"], undefined, team)}>
			<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]} initialSnapshots={[]}
				initialBudgets={[budget]} initialBillingAccounts={[]} canRead canManage availableCurrencies={["CNY"]} />
		</SessionGateProvider>;
		const view = render(page(first));
		const limit = screen.getByLabelText("costPage.budget.limit");
		if (action === "create") await user.type(screen.getByLabelText("costPage.budget.name"), "Original customer draft");
		if (action === "edit") await user.click(screen.getByRole("button", { name: "costPage.edit" }));
		if (action === "delete") await user.click(screen.getByRole("button", { name: "costPage.budget.delete" }));
		view.rerender(page("team_b"));
		csrfFetchMock.mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "The selected customer changed." }));
		if (action === "delete") await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "costPage.budget.deleteConfirmBtn" }));
		else {
			await user.clear(limit); await user.type(limit, "175");
			await user.click(screen.getByRole("button", { name: action === "edit" ? "costPage.saveChanges" : "costPage.budget.create" }));
		}
		expect(await screen.findByText("The selected customer changed.")).toBeInTheDocument();
		expect(csrfFetchMock).toHaveBeenCalledWith(action === "create" ? "/api/cost/budgets" : "/api/cost/budgets/budget-1",
			expect.objectContaining({ expectedTeamId: first, method: action === "create" ? "POST" : action === "edit" ? "PATCH" : "DELETE" }));
		if (action !== "delete") expect(limit).toHaveValue("175");
		else expect(screen.getByRole("dialog")).toBeInTheDocument();
		expect(addToastMock).not.toHaveBeenCalledWith("success", expect.anything());
	});

	// A budget could not be changed once created: a new limit meant deleting it and making it again.
	it("opens a budget in the form with its values and saves the change", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(screen.getByRole("button", { name: "costPage.edit" }));
		expect(screen.getByRole("heading", { name: "costPage.budget.editTitle" })).toBeInTheDocument();
		const limit = screen.getByRole("textbox", { name: "costPage.budget.limit" });
		expect(screen.getByRole("textbox", { name: "costPage.budget.name" })).toHaveValue("Production VPS");
		expect(limit).toHaveValue("100.00");
		// One edit at a time.
		expect(screen.getByRole("button", { name: "costPage.edit" })).toBeDisabled();

		await user.clear(limit);
		await user.type(limit, "150");
		await user.click(screen.getByRole("button", { name: "costPage.saveChanges" }));

		await waitFor(() => expect(csrfFetchMock).toHaveBeenCalledWith("/api/cost/budgets/budget-1", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ limitAmount: "150" }) })));
		expect(addToastMock).toHaveBeenCalledWith("success", "costPage.budget.updated");
		// Back to adding a budget, with empty fields.
		expect(screen.getByRole("button", { name: "costPage.budget.create" })).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "costPage.budget.name" })).toHaveValue("");
	});

	it("closes an edit that changed nothing without sending it", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(screen.getByRole("button", { name: "costPage.edit" }));
		await user.click(screen.getByRole("button", { name: "costPage.saveChanges" }));
		expect(addToastMock).toHaveBeenCalledWith("info", "costPage.unchanged");
		expect(csrfFetchMock).not.toHaveBeenCalledWith("/api/cost/budgets/budget-1", expect.anything());
		expect(screen.queryByRole("heading", { name: "costPage.budget.editTitle" })).not.toBeInTheDocument();
	});

	// A budget's switch decides whether it alerts; nothing on the page set it.
	it("switches a budget's alerts off and says so on its card", async () => {
		const user = userEvent.setup();
		csrfFetchMock.mockImplementation((_url: string, init?: RequestInit) =>
			Promise.resolve(init?.method === "PATCH" ? {} : { budgets: [{ ...budget, enabled: false }] }));
		renderPage();
		await user.click(screen.getByRole("button", { name: "costPage.budget.turnAlertsOff" }));
		await waitFor(() => expect(csrfFetchMock).toHaveBeenCalledWith("/api/cost/budgets/budget-1", expect.objectContaining({ method: "PATCH", expectedTeamId: null, body: JSON.stringify({ enabled: false }) })));
		expect(addToastMock).toHaveBeenCalledWith("success", "costPage.budget.alertsOff");
		expect(await screen.findByText("costPage.budget.alertsOffBadge")).toBeInTheDocument();
	});

	it("marks a budget whose alerts are off", () => {
		renderPage([{ ...budget, enabled: false }]);
		expect(screen.getByText("costPage.budget.alertsOffBadge")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "costPage.budget.turnAlertsOn" })).toBeInTheDocument();
	});

	it("exposes mobile ledger row actions and expandable notes without horizontal scroll", async () => {
		const user = userEvent.setup();
		render(
			<CostPageClient
				initialMonth="2026-06"
				initialCurrency="CNY"
				initialSummary={null}
				initialEntries={[{
					id: "entry-1",
					effectiveDate: "2026-06-15",
					category: "vps",
					provider: "CloudVendor",
					amount: "128.00",
					currency: "CNY",
					notes: "Long billing note for June instance renewal",
					sourceType: "server_monthly",
					createdAt: "2026-06-15T00:00:00.000Z",
				} as never]}
				initialSnapshots={[]}
				initialBudgets={[]}
				initialBillingAccounts={[]}
				canRead
				canManage
				availableCurrencies={["CNY"]}
			/>,
		);

		expect(screen.getAllByText("Long billing note for June instance renewal").some((el) => el.closest("details") !== null)).toBe(true);
		await user.click(screen.getByRole("button", { name: "ux.moreActions" }));
		expect(screen.getByRole("menuitem", { name: /adjustment/i })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "costPage.actions.edit" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "costPage.actions.delete" })).toBeInTheDocument();
	});
});
