import { screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/http/api-client";
import { SessionGateProvider } from "@/lib/auth/session-context";
import { gateFromRoles } from "@/lib/auth/session-gate";
import { isScopeSwitchReleasing, registerActiveWork, resetActiveWorkRegistryForTests } from "@/lib/forms/active-work-guard";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { CustomersClient, type Customer } from "../customers-client";
import { MORE_ACTIONS } from "@/test/row-actions";
import { CustomerSwitcher } from "@/components/customer-switcher";

/** A platform administrator working in Acme: may manage customers and users. */
const adminGate = gateFromRoles(["admin"], undefined, "team_a");
const render = (gate = adminGate) => renderWithI18n(<SessionGateProvider value={gate}><CustomersClient /></SessionGateProvider>);

const addToastMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), patch: vi.fn(), post: vi.fn(), delete: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => "/customers" }));
vi.mock("@/components/toast-provider", () => ({
  useToast: () => ({ addToast: addToastMock }),
  ToastProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../identity-templates-section", () => ({ IdentityTemplatesSection: () => null }));
vi.mock("../customer-members-dialog", () => ({ CustomerMembersDialog: () => null }));

const acme: Customer = {
  id: "team_a", slug: "acme", name: "Acme", description: null, createdAt: "2026-10-01T00:00:00.000Z", deletedAt: null,
  _count: { members: 2, servers: 3, storageNodes: 1 },
};
const gone: Customer = { ...acme, id: "team_old", slug: "old", name: "Old Co", deletedAt: "2026-10-05T00:00:00.000Z" };
const firstPage = { teams: [acme], deletedTeams: [gone], page: 1, deletedPage: 1, pageSize: 16, total: 1, deletedTotal: 1 };

/** An item of the page's only row menu, once the list has loaded. */
async function rowAction(user: UserEvent, name: string | RegExp) {
  await user.click(await screen.findByRole("button", { name: MORE_ACTIONS }));
  return screen.findByRole("menuitem", { name });
}

describe("CustomersClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.get).mockResolvedValue(firstPage);
  });
  afterEach(() => { act(() => resetActiveWorkRegistryForTests()); });

  it("lists customers with their resource counts and the deleted ones", async () => {
    render();
    expect(await screen.findByText("Acme")).toBeInTheDocument();
    expect(screen.getByText("3 台服务器")).toBeInTheDocument();
    expect(screen.getByText("Old Co")).toBeInTheDocument();
  });

  it("deletes a customer only after its name is typed", async () => {
    const user = userEvent.setup();
    render();
    await user.click(await rowAction(user, "删除客户"));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "删除客户" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText("输入客户名称“Acme”以确认"), "Acme");
    await user.click(confirm);
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/teams/team_a"));
  });

  it("restores a deleted customer", async () => {
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByText("已删除的客户"));
    await user.click(await screen.findByRole("button", { name: "恢复" }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/teams/team_old/restore"));
  });

  it("locks draft fields and cancel while the create request is pending", async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers<unknown>();
    vi.mocked(api.post).mockReturnValueOnce(pending.promise);
    render();
    await screen.findByText("Acme");
    await user.click(screen.getByRole("button", { name: "新建客户" }));
    await user.type(screen.getByLabelText("客户名称"), "First customer");
    await user.click(screen.getByRole("button", { name: "新建客户" }));
    expect(api.post).toHaveBeenCalledWith("/api/teams", expect.objectContaining({ name: "First customer" }));
    expect(screen.getByLabelText("客户名称")).toBeDisabled();
    expect(document.querySelector("#customer-slug")).toBeDisabled();
    expect(document.querySelector("#customer-description")).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    await act(async () => { pending.resolve({ success: true }); });
    await user.click(screen.getByRole("button", { name: "新建客户" }));
    expect(screen.getByLabelText("客户名称")).toHaveValue("");
  });

  it("points a new customer to its next step, the account form with that customer chosen", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockResolvedValueOnce({ success: true, team: { id: "team_new", name: "Beta" } });
    render();
    await screen.findByText("Acme");
    await user.click(screen.getByRole("button", { name: "新建客户" }));
    await user.type(screen.getByLabelText("客户名称"), "Beta");
    const createButtons = screen.getAllByRole("button", { name: "新建客户" });
    await user.click(createButtons[createButtons.length - 1]!);
    expect(await screen.findByRole("link", { name: "下一步：为“Beta”创建账号" })).toHaveAttribute("href", "/users?create=1&teamId=team_new");
  });

  it("shows a creation from a later page at the top and updates the picker without asking for it again", async () => {
    const user = userEvent.setup();
    const created = { ...acme, id: "new", name: "Brand New", slug: "new" };
    let saved = false;
    vi.mocked(api.post).mockImplementationOnce(async () => {
      saved = true;
      return { success: true, team: created };
    });
    vi.mocked(api.get).mockImplementation(async (url) => {
      if (url === "/api/teams?view=directory") return { teams: [acme], currentTeamId: acme.id };
      const params = new URL(url, "https://hub.example").searchParams;
      const page = Number(params.get("page"));
      return { ...firstPage, page, total: 30, teams: saved && page === 1 ? [created] : [acme] };
    });
    renderWithI18n(<SessionGateProvider value={adminGate}><CustomerSwitcher /><CustomersClient /></SessionGateProvider>);
    await user.click(await screen.findByRole("button", { name: "下一页" }));
    await waitFor(() => expect(api.get).toHaveBeenLastCalledWith("/api/teams?view=management&page=2&deletedPage=1", expect.anything()));
    await user.click(screen.getByRole("button", { name: "新建客户" }));
    await user.type(screen.getByLabelText("客户名称"), "Brand New{Enter}");
    expect(await screen.findByRole("option", { name: created.name })).toBeInTheDocument();
    expect(await screen.findByText(created.name, { selector: "span" })).toBeInTheDocument();
    expect(vi.mocked(api.get).mock.calls.map(([url]) => url)).toEqual([
      "/api/teams?view=directory", "/api/teams?view=management&page=1&deletedPage=1",
      "/api/teams?view=management&page=2&deletedPage=1", "/api/teams?view=management&page=1&deletedPage=1",
    ]);
  });

  it("moves the selected customer to the archive and back even when refreshing the router preserves the page", async () => {
    const user = userEvent.setup();
    let archived = false;
    vi.mocked(api.delete).mockImplementationOnce(async () => { archived = true; });
    vi.mocked(api.post).mockImplementationOnce(async () => { archived = false; });
    vi.mocked(api.get).mockImplementation(async (url) => {
      if (url === "/api/teams?view=directory") return { teams: [acme], currentTeamId: acme.id };
      return archived
        ? { ...firstPage, total: 0, teams: [], deletedTeams: [{ ...acme, deletedAt: gone.deletedAt }] }
        : { ...firstPage, deletedTotal: 0, deletedTeams: [] };
    });
    renderWithI18n(<SessionGateProvider value={adminGate}><CustomerSwitcher /><CustomersClient /></SessionGateProvider>);
    await user.click(await rowAction(user, "删除客户"));
    await user.type(screen.getByLabelText("输入客户名称“Acme”以确认"), "Acme{Enter}");
    await user.click(await screen.findByText("已删除的客户"));
    expect(screen.getByRole("combobox")).toHaveValue("");
    expect(screen.queryByRole("option", { name: "Acme" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "恢复" }));
    expect(await screen.findByRole("option", { name: "Acme" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: MORE_ACTIONS })).toBeInTheDocument();
    expect(screen.queryByText("已删除的客户")).not.toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(4);
  });

  it("leaves out the next step for someone who may not create accounts", async () => {
    const user = userEvent.setup();
    render(gateFromRoles([], ["team:read", "team:manage"], null));
    await screen.findByText("Acme");
    await user.click(screen.getByRole("button", { name: "新建客户" }));
    await user.type(screen.getByLabelText("客户名称"), "Beta");
    await user.keyboard("{Enter}");
    expect(await screen.findByText("客户“Beta”已创建，现在还没有可以登录的账号。")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "下一步：为“Beta”创建账号" })).not.toBeInTheDocument();
  });

  it("says a refused customer in its form, which keeps what was typed", async () => {
    const user = userEvent.setup();
    vi.mocked(api.post).mockRejectedValueOnce(new Error("标识已被使用"));
    render();
    await screen.findByText("Acme");
    await user.click(screen.getByRole("button", { name: "新建客户" }));
    await user.type(screen.getByLabelText("客户名称"), "Beta");
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("标识已被使用");
    expect(screen.getByLabelText("客户名称")).toHaveValue("Beta");
  });

  it("closes the form from its own Cancel, asking first when something was typed", async () => {
    const user = userEvent.setup();
    render();
    await screen.findByText("Acme");
    await user.click(screen.getByRole("button", { name: "新建客户" }));
    // One Cancel, in the form: the header's command waits while the form is open.
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByLabelText("客户名称")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "新建客户" }));
    await user.type(screen.getByLabelText("客户名称"), "Beta");
    await user.click(screen.getByRole("button", { name: "取消" }));
    const dialog = await screen.findByRole("dialog", { name: "放弃未保存的更改？" });
    await user.click(within(dialog).getByRole("button", { name: "放弃并离开" }));
    await waitFor(() => expect(screen.queryByLabelText("客户名称")).not.toBeInTheDocument());
  });

  it("edits a customer in the form it was made with, sending only what changed", async () => {
    const user = userEvent.setup();
    render();
    await user.click(await rowAction(user, "编辑"));

    expect(screen.getByRole("heading", { name: "编辑客户：Acme" })).toBeInTheDocument();
    expect(screen.getByLabelText("客户名称")).toHaveValue("Acme");
    // The slug cannot change: disabled, with the reason beside it.
    expect(screen.getByLabelText("标识")).toBeDisabled();
    expect(screen.getByText("标识在客户创建后不能修改。")).toBeInTheDocument();
    // While the form is open, the list's edit waits for it.
    expect(await rowAction(user, "编辑")).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");

    // Saved without a change: closes without asking the server.
    await user.click(screen.getByRole("button", { name: "保存修改" }));
    expect(screen.queryByLabelText("客户名称")).not.toBeInTheDocument();
    expect(api.patch).not.toHaveBeenCalled();

    await user.click(await rowAction(user, "编辑"));
    await user.type(screen.getByLabelText("客户名称"), " Corp");
    await user.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/teams/team_a", { name: "Acme Corp" }));
    await waitFor(() => expect(screen.queryByLabelText("客户名称")).not.toBeInTheDocument());
  });

  it("says a refused delete in the dialog, which stays open", async () => {
    const user = userEvent.setup();
    vi.mocked(api.delete).mockRejectedValueOnce(new Error("客户仍有运行中的任务"));
    render();
    await user.click(await rowAction(user, "删除客户"));
    const dialog = await screen.findByRole("dialog");
    // Enter in the name field confirms, as the button does.
    await user.type(within(dialog).getByLabelText("输入客户名称“Acme”以确认"), "Acme{Enter}");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("客户仍有运行中的任务");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("warns what deleting the customer being worked in ends, and lets the reload through", async () => {
    const user = userEvent.setup();
    const upload = registerActiveWork("upload", 2);
    let releasingDuringDelete = false;
    vi.mocked(api.delete).mockImplementationOnce(async () => {
      releasingDuringDelete = isScopeSwitchReleasing();
    });
    render();
    await user.click(await rowAction(user, "删除客户"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("这是你当前所在的客户")).toBeInTheDocument();
    expect(within(dialog).getByText(/2 个进行中的上传/)).toBeInTheDocument();

    await user.type(within(dialog).getByLabelText("输入客户名称“Acme”以确认"), "Acme");
    await user.click(within(dialog).getByRole("button", { name: "删除客户" }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/api/teams/team_a"));
    expect(releasingDuringDelete).toBe(true);
    act(() => upload());
  });

  it("does not warn about active work when another customer is deleted", async () => {
    const user = userEvent.setup();
    const upload = registerActiveWork("upload", 1);
    render(gateFromRoles(["admin"], undefined, "team_other"));
    await user.click(await rowAction(user, "删除客户"));
    expect(within(await screen.findByRole("dialog")).queryByText("这是你当前所在的客户")).not.toBeInTheDocument();
    act(() => upload());
  });

  it("offers a retry instead of an empty list when customers cannot load", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("Database offline"));
    render();
    expect(await screen.findByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(screen.queryByText("还没有客户")).not.toBeInTheDocument();
  });

  it("filters and paginates large customer directories and exposes section jump links", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 20 }, (_, i) => ({
      ...acme,
      id: `team_${i}`,
      slug: `cust-${i}`,
      name: `Customer ${i}`,
    }));
    vi.mocked(api.get).mockImplementation(async (url) => {
      const params = new URL(url, "https://hub.example").searchParams;
      const page = Number(params.get("page"));
      const matching = many.filter((customer) => customer.slug.includes(params.get("q") ?? ""));
      return { ...firstPage, teams: matching.slice((page - 1) * 16, page * 16), total: matching.length, page };
    });
    render();

    expect(await screen.findByText("Customer 0")).toBeInTheDocument();
    expect(screen.queryByText("Customer 19")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "身份模板" })).toHaveAttribute("href", "#customer-identity-templates");

    await user.click(screen.getByRole("button", { name: "下一页" }));
    expect(await screen.findByText("Customer 19")).toBeInTheDocument();
    expect(api.get).toHaveBeenLastCalledWith("/api/teams?view=management&page=2&deletedPage=1", expect.anything());
    const finder = screen.getByLabelText("按名称或标识查找客户");
    await user.type(finder, "cust-19");
    await waitFor(() => expect(api.get).toHaveBeenLastCalledWith("/api/teams?view=management&page=1&deletedPage=1&q=cust-19", expect.anything()));
    expect(screen.getByText("Customer 19")).toBeInTheDocument();
    expect(screen.queryByText("Customer 0")).not.toBeInTheDocument();
    expect(screen.queryByText("Customer 18")).not.toBeInTheDocument();
  });
});
