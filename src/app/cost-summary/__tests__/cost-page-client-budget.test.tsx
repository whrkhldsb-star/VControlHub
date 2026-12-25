import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { api, addToastMock } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }, addToastMock: vi.fn(),
}));
vi.mock("@/lib/http/api-client", () => ({ api }));
vi.mock("@/lib/i18n/use-locale", () => ({ useI18n: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/components/toast-provider", () => ({ useToast: () => ({ addToast: addToastMock }) }));
// The edit form's unsaved-changes guard intercepts navigation through the router.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

import { CostPageClient } from "../cost-page-client";
import { changedBudgetFields, CostBudgetPanel } from "../cost-budget-panel";
import { ApiError } from "@/lib/http/api-client-error";
import { SessionGateProvider } from "@/lib/auth/session-context";
import { gateFromRoles } from "@/lib/auth/session-gate";

/** An item of the page's only row menu; labels are their keys here. */
async function openRowMenuItem(user: UserEvent, name: string) {
  await user.click(screen.getByRole("button", { name: "ux.moreActions" }));
  return screen.findByRole("menuitem", { name });
}

const openBudgetForm = (user: UserEvent) => user.click(screen.getByRole("button", { name: "costPage.budget.create" }));

describe("CostPageClient budgets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    api.get.mockResolvedValue({ budgets: [] });
    api.post.mockResolvedValue({ result: { notificationsSent: 0 } });
  });

  it("renders budget progress and supports manual alert check", async () => {
    const user = userEvent.setup();
    render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
      initialBudgets={[{ id: "budget-1", category: "vps", name: "Production VPS", limitAmount: "100.00", currency: "CNY", period: "monthly", alertThresholdPercent: 80, enabled: true, usageAmount: "85.00", usagePercent: 85, usageStatus: "threshold" as const, periodStart: "2026-06-01", periodEnd: "2026-06-30", otherCurrencyUsage: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }]}
      initialBillingAccounts={[]}
      canManage availableCurrencies={["CNY"]} />);
    expect(screen.getByText("Production VPS")).toBeInTheDocument();
    expect(screen.getByText("85.0%")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "costPage.budget.check" }));
    expect(api.post).toHaveBeenCalledWith("/api/cost/budgets/check", undefined, { expectedTeamId: null });
  });

  it("[G-10] writes a budget's spending and limit in the money format of the page's totals", () => {
    render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
      initialBudgets={[{ id: "budget-1", category: "vps", name: "Production VPS", limitAmount: "2000.00", currency: "CNY", period: "monthly", alertThresholdPercent: 80, enabled: true, usageAmount: "1966.76", usagePercent: 98.3, usageStatus: "threshold" as const, periodStart: "2026-06-01", periodEnd: "2026-06-30", otherCurrencyUsage: [{ currency: "USD", totalAmount: "1250.50", entryCount: 2 }], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }]}
      initialBillingAccounts={[]}
      canManage availableCurrencies={["CNY", "USD"]} />);
    expect(screen.getByText("CN¥1,966.76 / CN¥2,000.00")).toBeInTheDocument();
    expect(screen.queryByText(/1966\.76/)).not.toBeInTheDocument();
  });

  it.each([false, true])("keeps a newer budget draft while the previous one is saving (remount: %s)", async remount => {
    // The fields stay editable while saving; clearing them on success threw
    // away a draft that had not been submitted.
    const user = userEvent.setup();
    let finish!: () => void;
    api.post.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({}); }));
    const mount = () => render(<CostPageClient userId="pending-save-user" initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
      initialBudgets={[]} initialBillingAccounts={[]} canManage availableCurrencies={["CNY"]} />);
    let view = mount();
    await openBudgetForm(user);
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
    api.post.mockRejectedValueOnce(new Error("Budget limit must be greater than zero"));
    render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
      initialBudgets={[]} initialBillingAccounts={[]} canManage availableCurrencies={["CNY"]} />);
    // The page starts with its lists: a form appears when it is asked for, ready to be typed in.
    expect(screen.queryByLabelText("costPage.budget.name")).not.toBeInTheDocument();
    await openBudgetForm(user);
    expect(screen.getByLabelText("costPage.budget.name")).toHaveFocus();
    for (const field of ["name", "category", "limit", "currency", "period", "alertThreshold"]) {
      expect(screen.getByText(`costPage.budget.${field}`, { selector: "label" })).toBeInTheDocument();
    }
    const name = screen.getByLabelText("costPage.budget.name");
    const form = name.closest("form")!;
    // The currency reads as on the rest of the page, not as a bare code.
    expect(within(form).getByRole("option", { name: "costPage.currency.CNY" })).toBeInTheDocument();

    await user.click(within(form).getByRole("button", { name: "costPage.budget.create" }));
    expect(within(form).getByRole("alert")).toHaveTextContent("costPage.budget.error.nameRequired");
    expect(api.post).not.toHaveBeenCalled();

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
    api.delete.mockRejectedValueOnce(new Error("Budget is locked"));
    render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
      initialBudgets={[{ id: "budget-1", category: "vps", name: "Production VPS", limitAmount: "100.00", currency: "CNY", period: "monthly", alertThresholdPercent: 80, enabled: true, usageAmount: "0.00", usagePercent: 0, usageStatus: "within" as const, otherCurrencyUsage: [] } as never]}
      initialBillingAccounts={[]} canManage availableCurrencies={["CNY"]} />);
    await user.click(await openRowMenuItem(user, "costPage.budget.delete"));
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
    api.get.mockImplementation((url: string) => {
      if (url === "/api/cost/budgets") return Promise.resolve({ budgets: [{ ...budget, usageAmount: "90.00", usagePercent: 90, usageStatus: "threshold" }] });
      return Promise.resolve({ summary: null, entries: [], snapshots: [] });
    });
    render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
      initialBudgets={[budget as never]} initialBillingAccounts={[]} canManage availableCurrencies={["CNY"]} />);
    expect(screen.getByText("0.0%")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "costPage.actions.refresh" }));
    expect(await screen.findByText("90.0%")).toBeInTheDocument();
  });
});

describe("CostPageClient budget changes", () => {
  const budget = { id: "budget-1", category: "vps" as const, name: "Production VPS", limitAmount: "100.00", currency: "CNY" as const, period: "monthly" as const, alertThresholdPercent: 80, enabled: true, usageAmount: "85.00", usagePercent: 85, usageStatus: "threshold" as const, periodStart: "2026-06-01", periodEnd: "2026-06-30", otherCurrencyUsage: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  const renderPage = (budgets = [budget]) => render(<CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
    initialBudgets={budgets} initialBillingAccounts={[]} canManage availableCurrencies={["CNY", "USD"]} />);

  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    api.get.mockResolvedValue({ budgets: [budget] });
  });

  it("shows a failed page refresh even when it superseded the read after an alert check", async () => {
    api.post.mockResolvedValueOnce({ result: { notificationsSent: 0 } });
    api.get.mockReturnValueOnce(new Promise(() => {})).mockRejectedValueOnce(new Error("Usage unavailable"));
    const panel = (refreshToken: number) => (
      <CostBudgetPanel initialBudgets={[budget]} canManage currencies={["CNY"]} refreshToken={refreshToken} />
    );
    const view = render(panel(0));
    await userEvent.click(screen.getByRole("button", { name: "costPage.budget.check" }));
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
    view.rerender(panel(1));
    expect(await screen.findByText("Usage unavailable")).toBeInTheDocument();
    expect(screen.getByText("Production VPS")).toBeInTheDocument();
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
      <CostPageClient userId={userId} initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
        initialBudgets={[budget]} initialBillingAccounts={[]} canManage availableCurrencies={["CNY", "USD"]} />
    </SessionGateProvider>);
    const name = () => screen.getByLabelText("costPage.budget.name");
    const limit = () => screen.getByLabelText("costPage.budget.limit");
    const save = () => screen.getByRole("button", { name: action === "edit" ? "costPage.saveChanges" : "costPage.budget.create" });
    let view = mount("__ALL__");
    if (action === "edit") await user.click(screen.getByRole("button", { name: "costPage.edit" }));
    else { await openBudgetForm(user); await user.type(name(), "Customer budget"); }
    await user.clear(limit()); await user.type(limit(), "175");
    await user.selectOptions(screen.getByLabelText("costPage.budget.currency"), "USD");
    const saveRequest = action === "edit" ? api.patch : api.post;
    saveRequest.mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "The selected customer changed." }));
    await user.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("The selected customer changed.");
    view.unmount();
    for (const [team, account] of [[null, "admin-a"], ["__ALL__", "admin-b"]] as const) {
      view = mount(team, account);
      expect(screen.queryByLabelText("costPage.budget.name")).not.toBeInTheDocument();
      view.unmount();
    }
    view = mount("__ALL__");
    expect(name()).toHaveValue(action === "edit" ? budget.name : "Customer budget");
    expect(limit()).toHaveValue("175");
    expect(screen.getByLabelText("costPage.budget.currency")).toHaveValue("USD");
    if (action === "edit") {
      await user.click(save());
      expect(api.patch).toHaveBeenCalledWith(`/api/cost/budgets/${budget.id}`,
        { limitAmount: "175", currency: "USD" }, { expectedTeamId: "__ALL__" });
    } else {
      await user.click(within(name().closest("form")!).getByRole("button", { name: "costPage.cancelEdit" }));
      await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "common.unsaved.discard" }));
    }
    view.unmount(); mount("__ALL__");
    expect(screen.queryByLabelText("costPage.budget.name")).not.toBeInTheDocument();
  });

  it("clears a persisted draft only after confirming Discard to follow a link", async () => {
    const user = userEvent.setup();
    const mount = () => render(<><a href="/audit">Audit log</a>
      <CostPageClient userId="admin-a" initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
        initialBudgets={[budget]} initialBillingAccounts={[]} canManage availableCurrencies={["CNY"]} /></>);
    let view = mount();
    await openBudgetForm(user);
    await user.type(screen.getByLabelText("costPage.budget.name"), "Temporary");
    await user.click(screen.getByRole("link", { name: "Audit log" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "common.unsaved.stay" }));
    view.unmount(); view = mount();
    expect(screen.getByLabelText("costPage.budget.name")).toHaveValue("Temporary");
    await user.click(screen.getByRole("link", { name: "Audit log" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "common.unsaved.discard" }));
    view.unmount(); mount();
    expect(screen.queryByLabelText("costPage.budget.name")).not.toBeInTheDocument();
  });

  it.each(["create", "edit", "delete"])("keeps the %s intent and draft when another tab changes customer", async action => {
    const user = userEvent.setup(), first = action === "edit" ? null : "team_a";
    const page = (team: string | null) => <SessionGateProvider value={gateFromRoles(["admin"], undefined, team)}>
      <CostPageClient initialMonth="2026-06" initialCurrency="CNY" initialSummary={null} initialEntries={[]}
        initialBudgets={[budget]} initialBillingAccounts={[]} canManage availableCurrencies={["CNY"]} />
    </SessionGateProvider>;
    const view = render(page(first));
    const limit = () => screen.getByLabelText("costPage.budget.limit");
    if (action === "create") { await openBudgetForm(user); await user.type(screen.getByLabelText("costPage.budget.name"), "Original customer draft"); }
    if (action === "edit") await user.click(screen.getByRole("button", { name: "costPage.edit" }));
    if (action === "delete") await user.click(await openRowMenuItem(user, "costPage.budget.delete"));
    view.rerender(page("team_b"));
    const request = action === "create" ? api.post : action === "edit" ? api.patch : api.delete;
    request.mockRejectedValueOnce(new ApiError(409, { code: "CONFLICT", message: "The selected customer changed." }));
    if (action === "delete") await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "costPage.budget.deleteConfirmBtn" }));
    else {
      await user.clear(limit()); await user.type(limit(), "175");
      await user.click(screen.getByRole("button", { name: action === "edit" ? "costPage.saveChanges" : "costPage.budget.create" }));
    }
    expect(await screen.findByText("The selected customer changed.")).toBeInTheDocument();
    const url = action === "create" ? "/api/cost/budgets" : "/api/cost/budgets/budget-1";
    if (action === "delete") expect(request).toHaveBeenCalledWith(url, { expectedTeamId: first });
    else expect(request).toHaveBeenCalledWith(url, expect.any(Object), { expectedTeamId: first });
    if (action !== "delete") expect(limit()).toHaveValue("175");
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
    // One edit at a time, and the button says so when it is pressed.
    expect(screen.getByRole("button", { name: "costPage.edit" })).toHaveAttribute("aria-disabled", "true");

    await user.clear(limit);
    await user.type(limit, "150");
    await user.click(screen.getByRole("button", { name: "costPage.saveChanges" }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/cost/budgets/budget-1", { limitAmount: "150" }, { expectedTeamId: null }));
    expect(addToastMock).toHaveBeenCalledWith("success", "costPage.budget.updated");
    // The form closes; the next one starts empty.
    expect(screen.queryByRole("textbox", { name: "costPage.budget.name" })).not.toBeInTheDocument();
    await openBudgetForm(user);
    expect(screen.getByRole("textbox", { name: "costPage.budget.name" })).toHaveValue("");
  });

  it("closes an edit that changed nothing without sending it", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "costPage.edit" }));
    await user.click(screen.getByRole("button", { name: "costPage.saveChanges" }));
    expect(addToastMock).toHaveBeenCalledWith("info", "costPage.unchanged");
    expect(api.patch).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "costPage.budget.editTitle" })).not.toBeInTheDocument();
  });

  // A budget's switch decides whether it alerts; nothing on the page set it.
  it("switches a budget's alerts off and says so on its card", async () => {
    const user = userEvent.setup();
    api.get.mockResolvedValue({ budgets: [{ ...budget, enabled: false }] });
    renderPage();
    await user.click(await openRowMenuItem(user, "costPage.budget.turnAlertsOff"));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/cost/budgets/budget-1", { enabled: false }, { expectedTeamId: null }));
    expect(addToastMock).toHaveBeenCalledWith("success", "costPage.budget.alertsOff");
    expect(await screen.findByText("costPage.budget.alertsOffBadge")).toBeInTheDocument();
  });

  it("marks a budget whose alerts are off", async () => {
    renderPage([{ ...budget, enabled: false }]);
    expect(screen.getByText("costPage.budget.alertsOffBadge")).toBeInTheDocument();
    expect(await openRowMenuItem(userEvent.setup(), "costPage.budget.turnAlertsOn")).toBeInTheDocument();
  });

  it("exposes mobile ledger row actions, folds a long note and shows a short one", async () => {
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
          notes: "Long billing note for June instance renewal, with the snapshot storage of the old disk",
          sourceType: "server_monthly",
          createdAt: "2026-06-15T00:00:00.000Z",
        } as never, {
          id: "entry-2", effectiveDate: "2026-06-14", category: "bandwidth", provider: "Transit", amount: "7.00", currency: "CNY",
          notes: "Extra traffic", sourceType: null, createdAt: "2026-06-14T00:00:00.000Z",
        } as never]}
        initialBudgets={[]}
        initialBillingAccounts={[]}
        canManage
        availableCurrencies={["CNY"]}
      />,
    );

    expect(screen.getAllByText(/^Long billing note/).some((el) => el.closest("details") !== null)).toBe(true);
    expect(screen.getAllByText("Extra traffic").some((el) => el.closest("details") !== null)).toBe(false);
    // The phone's card and the table's row each have their menu, with the same actions.
    const [card, , row] = screen.getAllByRole("button", { name: "ux.moreActions" });
    await user.click(row!);
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["costPage.actions.delete"]);
    // What a billing source wrote is corrected beside it: the row offers that in place of "edit".
    expect(screen.getByRole("button", { name: /adjustment/i })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(card!);
    expect(screen.getByRole("menuitem", { name: /adjustment/i })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "costPage.actions.edit" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "costPage.actions.delete" })).toBeInTheDocument();
  });
});
