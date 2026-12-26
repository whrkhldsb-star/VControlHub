import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UserManagementClient } from "../users-client";
import UsersPage from "../page";
import { BUILTIN_IDENTITY_TEMPLATES } from "@/lib/auth/identity-templates";
import { api } from "@/lib/http/api-client";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { MORE_ACTIONS, openRowMenuItem } from "@/test/row-actions";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }));
const canManage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: canManage }));
vi.mock("@/lib/auth/page-guard", () => ({ requirePagePermission: async () => ({ userId: "admin_1", currentTeamId: "team_a" }) }));
vi.mock("@/lib/auth/password-policy", () => ({ loadPasswordPolicy: async () => undefined }));

// The query the page was opened with (`?create=1&teamId=…` opens the create form); the form's
// unsaved-changes guard navigates with the router.
const navigation = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/users",
  useSearchParams: () => new URLSearchParams(navigation.search),
}));

vi.mock("../user-permission-panel", () => ({
  UserPermissionPanel: () => <div>权限配置面板</div>,
}));

const user = {
  id: "user_1",
  username: "alice",
  displayName: "Alice",
  status: "ACTIVE",
  mustChangePassword: false,
  createdAt: "2026-05-25T00:00:00.000Z",
  accountType: "customer",
  customer: { id: "team_a", name: "Acme", deleted: false },
  identityTemplate: { id: "identity:viewer", name: "客户只读", isBuiltin: true },
};

/** The directory with two customers, for the create form. */
function directory(users: unknown[] = [user]) {
  vi.mocked(api.get).mockImplementation((url) => {
    if (url.startsWith("/api/teams")) return Promise.resolve({ teams: [{ id: "team_a", name: "Acme" }, { id: "team_b", name: "Beta" }] });
    if (url.startsWith("/api/identity-templates")) return Promise.resolve({
      templates: BUILTIN_IDENTITY_TEMPLATES.map(template => ({ ...template, isBuiltin: true, name: template.key })),
    });
    return Promise.resolve({ users, total: users.length });
  });
}

const listReads = () => vi.mocked(api.get).mock.calls
  .filter(([url]) => url.startsWith("/api/users"))
  .map(([url]) => url);

describe("UserManagementClient", () => {
  afterEach(() => {
    navigation.search = "";
    window.history.replaceState(null, "", "/");
  });

  it("shows each account's customer and identity template", async () => {
    vi.mocked(api.get).mockResolvedValue({ users: [user] });

    render(<UserManagementClient />);

    expect(await screen.findByText("Acme")).toBeInTheDocument();
    expect(screen.getByText("客户只读")).toBeInTheDocument();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("S2-P1-4 · lets an administrator reset a locked-out account's two-factor, after a confirmation", async () => {
    const protectedUser = { ...user, twoFactorEnabled: true };
    directory([protectedUser]);
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });

    const actor = userEvent.setup();
    render(<UserManagementClient canManage currentUserId="admin_1" />, { locale: "en" });
    expect(await screen.findByText("Two-factor on")).toBeInTheDocument();
    await actor.click(await openRowMenuItem(actor, "Reset two-factor"));
    // One click resets nothing.
    expect(api.patch).not.toHaveBeenCalled();
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(/turns off two-factor authentication for alice/)).toBeInTheDocument();
    expect(dialog.getByText(/password alone is enough to sign in/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Reset two-factor" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/users", { userId: "user_1", action: "reset_2fa" }));
    expect(api.patch).toHaveBeenCalledOnce();
  });

  it("S2-P1-4 · offers no two-factor reset for an account without it, or for the administrator's own", async () => {
    vi.mocked(api.get).mockResolvedValue({ users: [user, { ...user, id: "admin_1", username: "root", displayName: "Root", twoFactorEnabled: true }] });
    const actor = userEvent.setup();
    render(<UserManagementClient canManage currentUserId="admin_1" />, { locale: "en" });
    expect(await screen.findByText("Alice")).toBeInTheDocument();
    for (const more of screen.getAllByRole("button", { name: MORE_ACTIONS })) {
      await actor.click(more);
      expect(await screen.findByRole("menu")).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Reset two-factor" })).not.toBeInTheDocument();
      await actor.keyboard("{Escape}");
    }
  });

  it("keeps lifting a sign-in lock in the menu of every account, locked or not", async () => {
    // The page sees only a lock on the whole account; one on a single address is lifted by the same action, unseen.
    const actor = userEvent.setup();
    const locked = { ...user, id: "user_2", username: "bob", displayName: "Bob", loginLockedUntil: "2026-05-26T00:00:00.000Z" };
    directory([user, locked]);
    vi.mocked(api.patch).mockResolvedValueOnce({ success: true });
    render(<UserManagementClient canManage currentUserId="admin_1" />);
    expect(await screen.findByText("Bob")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "解除登录锁定" })).not.toBeInTheDocument();
    const aliceRow = screen.getByText("@alice").closest("[data-list-row]") as HTMLElement;
    expect(await openRowMenuItem(actor, /^解除登录锁定/, aliceRow)).toHaveTextContent("清除该账号因多次登录失败产生的锁定");
    await actor.keyboard("{Escape}");
    const bobRow = screen.getByText("@bob").closest("[data-list-row]") as HTMLElement;
    await actor.click(await openRowMenuItem(actor, /^解除登录锁定/, bobRow));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/api/users", { userId: "user_2", action: "unlock_login" }));
  });

  it("surfaces user list load errors instead of showing an empty list", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("用户列表加载失败"));

    render(<UserManagementClient />);

    // The list says so in a notice with a retry (it was an empty state that said the load failed).
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((node) => node.textContent?.includes("用户列表加载失败"))).toBe(true);
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(screen.queryByText("还没有用户")).not.toBeInTheDocument();
  });

  it("accepts the public API array response shape without crashing", async () => {
    vi.mocked(api.get).mockResolvedValue([user]);

    render(<UserManagementClient />);

    expect(await screen.findByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("@alice")).toBeInTheDocument();
    expect(screen.queryByText("用户列表加载失败，请稍后重试。")).not.toBeInTheDocument();
  });

  it("returns an out-of-range directory link to the last page with the same filters", async () => {
    navigation.search = "page=5&status=ACTIVE";
    vi.mocked(api.get).mockImplementation(async (url) => ({
      users: url.includes("page=2&") ? [user] : [],
      total: 51,
    }));
    render(<UserManagementClient />);

    expect(await screen.findByText("Alice")).toBeInTheDocument();
    expect(listReads()).toEqual(["/api/users?page=5&pageSize=50&status=ACTIVE", "/api/users?page=2&pageSize=50&status=ACTIVE"]);
    expect(window.location.search).toBe("?page=2&status=ACTIVE");
  });

  it("closes administrative dialogs and reloads the directory when the page becomes read-only", async () => {
    const actor = userEvent.setup();
    directory();
    canManage.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const page = render(await UsersPage());
    await screen.findByText("Alice");
    await actor.click(await openRowMenuItem(actor, "重置密码"));
    expect(await screen.findByLabelText("新密码")).toBeInTheDocument();

    directory([]);
    page.rerender(await UsersPage());
    expect(screen.queryByLabelText("新密码")).not.toBeInTheDocument();
    expect(await screen.findByText("还没有用户")).toBeInTheDocument();
    expect(screen.queryByText("Alice")).not.toBeInTheDocument();
  });

  it("shows an error when disabling a user fails and keeps the user visible", async () => {
    const actor = userEvent.setup();
    directory();
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("禁用失败"));

    render(<UserManagementClient canManage />);
    expect(await screen.findByText("Alice")).toBeInTheDocument();

    await actor.click(await openRowMenuItem(actor, "禁用"));
    // Asked first: one press used to sign the account out everywhere, on a button next to "reset password".
    const dialog = await screen.findByRole("dialog", { name: "禁用账号" });
    expect(dialog).toHaveTextContent("alice");
    expect(api.patch).not.toHaveBeenCalled();

    await actor.click(within(dialog).getByRole("button", { name: "禁用" }));
    // The refusal is shown in the dialog that asked, which stays open.
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("禁用失败");
    expect(screen.getByText("Alice")).toBeInTheDocument();

    await actor.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "禁用账号" })).not.toBeInTheDocument());
    expect(api.patch).toHaveBeenCalledOnce();
  });

  it("shows a refused password in the dialog it was typed in", async () => {
    const actor = userEvent.setup();
    directory();
    vi.mocked(api.patch).mockRejectedValueOnce(new Error("密码至少需要 12 个字符"));
    render(<UserManagementClient canManage />);
    expect(await screen.findByText("Alice")).toBeInTheDocument();
    await actor.click(await openRowMenuItem(actor, "重置密码"));
    const dialog = await screen.findByRole("dialog");
    await actor.type(within(dialog).getByLabelText("新密码"), "short");
    await actor.click(within(dialog).getByRole("button", { name: "确认重置" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("密码至少需要 12 个字符");
    expect(screen.getAllByText("密码至少需要 12 个字符")).toHaveLength(1);
    // Typed again: the last refusal goes.
    await actor.type(within(dialog).getByLabelText("新密码"), "-and-longer");
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says why an account cannot be created when the customers could not be read", async () => {
    // The request failed in silence: an empty list of customers and a button that stayed disabled.
    const actor = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (url) => {
      if (url === "/api/teams?view=directory") throw new Error("缺少权限: team:read");
      if (url === "/api/identity-templates") return { templates: [] };
      return { users: [user] };
    });
    render(<UserManagementClient canManage />);
    await actor.click(await screen.findByRole("button", { name: "创建用户" }));
    expect(await screen.findByText("缺少权限: team:read")).toBeInTheDocument();
  });

  it("says a customer is needed first, and links to customers, when there are none", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async (url) => {
      if (url === "/api/teams?view=directory") return { teams: [] };
      if (url === "/api/identity-templates") return { templates: [] };
      return { users: [user] };
    });
    render(<UserManagementClient canManage />);
    await actor.click(await screen.findByRole("button", { name: "创建用户" }));
    expect(await screen.findByText("需要先有客户")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "去新建客户" })).toHaveAttribute("href", "/customers");
    // A platform administrator needs no customer.
    await actor.click(screen.getByRole("button", { name: "平台管理员" }));
    expect(screen.queryByText("需要先有客户")).not.toBeInTheDocument();
  });

  it("offers to read the list again after it could not be loaded", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockRejectedValueOnce(new Error("用户列表加载失败")).mockResolvedValue({ users: [user], total: 1 });
    render(<UserManagementClient />);
    await actor.click(await screen.findByRole("button", { name: "重试" }));
    expect(await screen.findByText("Alice")).toBeInTheDocument();
  });

  it("hides write actions for read-only users (user:read without user:manage)", async () => {
    vi.mocked(api.get).mockResolvedValue({ users: [user] });

    render(<UserManagementClient canManage={false} />);
    expect(await screen.findByText("Alice")).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: "创建用户" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "禁用" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "权限配置" })).not.toBeInTheDocument();
    expect(screen.getByText("只读")).toBeInTheDocument();
  });

  it("offers the account type as one choice of two, and shows the customer fields for a customer account only", async () => {
    // The two types were filter chips inside a "radiogroup": announced as radio buttons, which they were not.
    const actor = userEvent.setup();
    directory([]);
    render(<UserManagementClient canManage />);
    await actor.click(await screen.findByRole("button", { name: "创建用户" }));

    const types = screen.getByRole("group", { name: "账号类型" });
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(within(types).getByRole("button", { name: "客户账号" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("所属客户")).toBeInTheDocument();
    await actor.click(within(types).getByRole("button", { name: "平台管理员" }));
    expect(within(types).getByRole("button", { name: "平台管理员" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByLabelText("所属客户")).not.toBeInTheDocument();
  });

  it("says what is empty when the directory has no accounts", async () => {
    vi.mocked(api.get).mockResolvedValue({ users: [], total: 0 });
    render(<UserManagementClient />);
    expect(await screen.findByText("还没有用户")).toBeInTheDocument();
    // Nothing to search yet.
    expect(screen.queryByRole("searchbox", { name: "搜索用户" })).not.toBeInTheDocument();
  });

  it("shows access beyond the template name before an account is submitted", async () => {
    const actor = userEvent.setup();
    directory();
    render(<UserManagementClient canManage currentTeamId="team_a" />);
    await actor.click(await screen.findByRole("button", { name: "创建用户" }));
    expect(await screen.findByText("“客户只读”也能提交工单。")).toBeVisible();
    await actor.selectOptions(screen.getByLabelText("身份模板"), "identity:files");
    expect(screen.getByText(/“仅文件”还授予/)).toHaveTextContent("工单");
    expect(screen.getByText(/处理本客户的全部工单并管理外部工单与消息集成/)).toBeVisible();
    expect(screen.getByText(/查看获准访问的服务器名称、登录用户和 IP 地址/)).toBeVisible();
    expect(screen.getByText("查看审计日志")).toBeVisible();
    expect(screen.getByText(/删除文件/)).toBeVisible();
    await actor.selectOptions(screen.getByLabelText("身份模板"), "identity:viewer");
    expect(screen.queryByText(/外部工单与消息集成/)).not.toBeInTheDocument();
  });

  it("uses the selected customer for successive accounts and names the assignment on the receipt", async () => {
    const actor = userEvent.setup();
    directory();
    vi.mocked(api.post).mockResolvedValueOnce({ id: "user_2" });
    render(<UserManagementClient canManage currentTeamId="team_b" />);
    expect(await screen.findByText(/此目录列出所有客户的账号/)).toBeVisible();
    await actor.click(screen.getByRole("button", { name: "创建用户" }));
    expect(screen.getByLabelText("所属客户")).toHaveValue("team_b");
    await actor.type(screen.getByLabelText("用户名 *"), "carol");
    await actor.type(screen.getByLabelText("密码 *"), "Correct-Horse-1");
    await actor.click(screen.getByRole("button", { name: "确认创建" }));
    expect(api.post).toHaveBeenCalledWith("/api/users", expect.objectContaining({
      account: { type: "customer", teamId: "team_b", identityTemplateId: "identity:viewer" },
    }));
    const receipt = await screen.findByRole("dialog");
    expect(receipt).toHaveTextContent("所属客户为Beta，身份模板为客户只读");
    await actor.click(within(receipt).getByRole("button", { name: "我已记下" }));
    await actor.click(await screen.findByRole("button", { name: "创建用户" }));
    expect(screen.getByLabelText("所属客户")).toHaveValue("team_b");
  });

  it("requires an explicit customer in the all-customers view", async () => {
    const actor = userEvent.setup();
    directory();
    render(<UserManagementClient canManage />);
    await actor.click(await screen.findByRole("button", { name: "创建用户" }));
    await actor.type(screen.getByLabelText("用户名 *"), "carol");
    await actor.type(screen.getByLabelText("密码 *"), "Correct-Horse-1");
    const customer = screen.getByLabelText("所属客户");
    expect(customer).toHaveValue("");
    expect(screen.getByRole("button", { name: "确认创建" })).toBeDisabled();
    await actor.selectOptions(customer, "team_b");
    expect(screen.getByRole("button", { name: "确认创建" })).toBeEnabled();
  });

  it("opens the create form from a link, with the customer the link names", async () => {
    // The next step after creating a customer links here with that customer.
    navigation.search = "create=1&teamId=team_b";
    window.history.replaceState(null, "", "/users?create=1&teamId=team_b");
    directory();
    render(<UserManagementClient canManage currentTeamId="team_a" />);

    const customer = await screen.findByLabelText("所属客户");
    await waitFor(() => expect(customer).toHaveValue("team_b"));
    expect(within(screen.getByRole("group", { name: "账号类型" })).getByRole("button", { name: "客户账号" })).toHaveAttribute("aria-pressed", "true");
    // The link's parameters leave the address: a reload or Back does not open the form again.
    expect(window.location.search).toBe("");
    // The header's command waits while the form is open.
    expect(screen.queryByRole("button", { name: "创建用户" })).not.toBeInTheDocument();
  });

  it("chooses only a customer the account may choose from a link", async () => {
    navigation.search = "create=1&teamId=team_elsewhere";
    directory();
    render(<UserManagementClient canManage />);
    const customer = await screen.findByLabelText("所属客户");
    await within(customer).findByRole("option", { name: "Acme" });
    expect(customer).toHaveValue("");
  });

  it("leaves the form closed for an account that may not create users", async () => {
    navigation.search = "create=1&teamId=team_b";
    window.history.replaceState(null, "", "/users?create=1&teamId=team_b");
    vi.mocked(api.get).mockResolvedValue({ users: [user] });
    render(<UserManagementClient canManage={false} />);
    expect(await screen.findByText("Alice")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认创建" })).not.toBeInTheDocument();
    expect(window.location.search).toBe("");
  });

  it("closes the form from its own Cancel, asking first only when something was typed", async () => {
    // The header's create button turned into a Cancel that threw the typed account away without a word.
    const actor = userEvent.setup();
    navigation.search = "create=1&teamId=team_b";
    directory();
    render(<UserManagementClient canManage />);
    await waitFor(() => expect(screen.getByLabelText("所属客户")).toHaveValue("team_b"));

    // What the link and the page filled in is not input of the person's: nothing to ask about.
    await actor.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认创建" })).not.toBeInTheDocument();

    await actor.click(screen.getByRole("button", { name: "创建用户" }));
    await actor.type(screen.getByLabelText("用户名 *"), "carol");
    await actor.click(screen.getByRole("button", { name: "取消" }));
    const dialog = await screen.findByRole("dialog", { name: "放弃未保存的更改？" });
    await actor.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    expect(screen.getByLabelText("用户名 *")).toHaveValue("carol");

    await actor.click(screen.getByRole("button", { name: "取消" }));
    await actor.click(within(await screen.findByRole("dialog", { name: "放弃未保存的更改？" })).getByRole("button", { name: "放弃并离开" }));
    await waitFor(() => expect(screen.queryByLabelText("用户名 *")).not.toBeInTheDocument());
    await actor.click(screen.getByRole("button", { name: "创建用户" }));
    expect(screen.getByLabelText("用户名 *")).toHaveValue("");
  });

  it("searches the directory on the server, at once on Enter but not on an input method's Enter", async () => {
    const actor = userEvent.setup();
    directory();
    render(<UserManagementClient />);
    const box = await screen.findByRole("searchbox", { name: "搜索用户" });

    await actor.type(box, "ali");
    // The Enter that picks an input method's candidate is part of the typing.
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    expect(listReads()).not.toContain("/api/users?page=1&pageSize=50&q=ali");
    await actor.keyboard("{Enter}");
    await waitFor(() => expect(listReads()).toContain("/api/users?page=1&pageSize=50&q=ali"));
  });

  it("says when a search matched no account, and clears it", async () => {
    const actor = userEvent.setup();
    vi.mocked(api.get).mockImplementation(async url => url.includes("q=") ? { users: [], total: 0 } : { users: [user], total: 1 });
    render(<UserManagementClient />);
    const box = await screen.findByRole("searchbox", { name: "搜索用户" });
    await actor.type(box, "zzz{Enter}");
    expect(await screen.findByText("没有匹配的结果")).toBeInTheDocument();
    expect(screen.getByText("没有用户名或显示名称包含“zzz”的用户。")).toBeInTheDocument();
    await actor.click(screen.getByRole("button", { name: "清除搜索" }));
    expect(await screen.findByText("Alice")).toBeInTheDocument();
    // The same box, kept while the list read again.
    expect(screen.getByRole("searchbox", { name: "搜索用户" })).toBe(box);
    expect(box).toHaveValue("");
  });

  it("keeps a next user typed while the previous one was being created", async () => {
    // The first create's success reset the form and closed it, losing B.
    const actor = userEvent.setup();
    let finish: (value: unknown) => void = () => undefined;
    directory([]);
    vi.mocked(api.post).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<UserManagementClient canManage currentTeamId="team_a" />);

    await actor.click(await screen.findByRole("button", { name: "创建用户" }));
    const username = screen.getByLabelText("用户名 *");
    await actor.type(username, "alice");
    // The field, not its show/hide switch ("显示密码"), which the regex would match as well.
    await actor.type(screen.getByLabelText("密码 *"), "Correct-Horse-1");
    await actor.click(screen.getByRole("button", { name: "确认创建" }));
    await actor.clear(username);
    await actor.type(username, "bob");

    // The list reloads once the create has succeeded.
    const before = listReads().length;
    await act(async () => { finish({ id: "u_alice" }); });
    await waitFor(() => expect(listReads().length).toBeGreaterThan(before));
    expect(screen.getByLabelText("用户名 *")).toHaveValue("bob");
  });
});
