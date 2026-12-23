import { fireEvent, screen } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ServerCreateForm } from "../server-create-form";
import type { ServerActionState } from "../use-server-form";

const { actionStateMock } = vi.hoisted(() => ({
  actionStateMock: {
    current: {} as ServerActionState,
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

vi.mock("../use-server-form", () => ({
  useServerForm: (operation: string) => [operation === "create" ? actionStateMock.current : {}, vi.fn(), vi.fn()],
}));

describe("ServerCreateForm", () => {
  it("switches the unified form to RDP without Linux fields", () => {
    render(<ServerCreateForm sshKeys={[]} />);
    fireEvent.change(screen.getByLabelText("操作系统"), { target: { value: "WINDOWS" } });
    expect(screen.getByLabelText("RDP 端口")).toHaveValue(3389);
    expect(screen.getByLabelText("Windows 用户名")).toHaveValue("Administrator");
    expect(screen.getByLabelText("RDP 密码")).toBeRequired();
    expect(document.querySelector('[name="sshKeyId"]')).toBeNull();
    expect(document.querySelector('[name="storagePath"]')).toBeNull();
    expect(screen.queryByRole("group", { name: "连接方式" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存 Windows 服务器" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("操作系统"), { target: { value: "LINUX" } });
    expect(document.querySelector('[name="port"]')).toHaveValue(22);
    // Blank: the server picks the login user's own folder, not /root/drive for everyone.
    expect(document.querySelector('[name="storagePath"]')).toHaveValue("");
    expect(screen.getByText(/其他用户为 \/home\/<用户名>\/drive/)).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "连接方式" })).toBeInTheDocument();
  });
  beforeEach(() => {
    actionStateMock.current = {};
  });

  it("keeps the VPS password field empty by default when password auth is selected", async () => {
    const user = userEvent.setup();

    render(<ServerCreateForm sshKeys={[]} />);
    expect(screen.getByRole("group", { name: "连接方式" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "密码" }));

    const passwordInput = screen.getByLabelText("密码") as HTMLInputElement;
    expect(passwordInput).toHaveValue("");
    expect(passwordInput).not.toHaveAttribute("value", expect.stringMatching(/.+/));
  });

  it("requires a password in password mode and clears its error when switching to a key", () => {
    render(<ServerCreateForm sshKeys={[]} />);
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "deploy" } });
    const password = screen.getByPlaceholderText("输入 SSH 登录密码");
    expect(password).toBeRequired();
    fireEvent.invalid(password);
    expect(screen.getByRole("alert")).toHaveTextContent("请切换到“SSH 密钥”");
    fireEvent.click(screen.getByRole("button", { name: "SSH 密钥" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByLabelText("用户名")).toHaveValue("deploy");
    expect(screen.getByLabelText("SSH 密钥")).toBeRequired();
  });

  it("focuses the host field and associates a resolution failure with it", () => {
    const error = "控制台无法解析主机名 test.invalid";
    actionStateMock.current = { error, errorField: "host" };
    render(<ServerCreateForm sshKeys={[]} />);
    const host = screen.getByLabelText("IP / 主机名");
    expect(host).toHaveFocus();
    expect(host).toHaveAccessibleDescription(error);
    expect(host).toBeInvalid();
    expect(screen.getAllByText(error)).toHaveLength(1);
  });

  it("names Linux Agent installation requirements before the first connection", () => {
    render(<ServerCreateForm sshKeys={[]} />);
    fireEvent.click(screen.getByRole("button", { name: /Agent/ }));
    expect(screen.getByText(/Python 3\.5.*systemd.*root.*免密.*sudo/)).toBeVisible();
  });

  it("does not save an unreachable node as a draft unless the operator opts in", () => {
    render(<ServerCreateForm sshKeys={[]} />);

    expect(screen.getByRole("button", { name: "检测连接并获取指纹" })).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: /连接失败时保存为草稿/ }),
    ).not.toBeChecked();
  });

  it("keeps optional cost and storage settings collapsed until requested", () => {
    render(<ServerCreateForm sshKeys={[]} />);

    expect(screen.getByText("成本同步（可选）").closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("云盘与高级设置（可选）").closest("details")).not.toHaveAttribute("open");
  });

  it("asks for the login right after the address, and for costs after both", () => {
    render(<ServerCreateForm sshKeys={[]} />);
    const order = (first: Element, second: Element) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
    const costs = document.querySelector('[name="costMonthlyAmount"]')!;
    expect(order(screen.getByLabelText("IP / 主机名"), screen.getByLabelText("用户名"))).toBe(true);
    expect(order(screen.getByLabelText("用户名"), costs)).toBe(true);
    fireEvent.change(screen.getByLabelText("操作系统"), { target: { value: "WINDOWS" } });
    expect(order(screen.getByLabelText("RDP 密码"), document.querySelector('[name="costMonthlyAmount"]')!)).toBe(true);
  });

  it("chooses the customer of the last server added here, while it is still among them", () => {
    const options = [{ id: "team-a", name: "A" }, { id: "team-b", name: "B" }];
    const page = (offered = options) => render(<ServerCreateForm sshKeys={[]} targetCustomer={{ teamId: null, name: null, options: offered }} />);
    const first = page();
    const select = () => document.querySelector<HTMLSelectElement>('[name="targetTeamId"]')!;
    expect(select()).toHaveValue("");
    fireEvent.change(select(), { target: { value: "team-b" } });
    actionStateMock.current = { success: "saved", serverId: "srv-1" };
    first.rerender(<ServerCreateForm sshKeys={[]} targetCustomer={{ teamId: null, name: null, options }} />);
    first.unmount();
    actionStateMock.current = {};
    const next = page();
    expect(select()).toHaveValue("team-b");
    next.unmount();
    page([options[0]!]);
    expect(select()).toHaveValue("");
    window.localStorage.clear();
  });

  it("shows what came of the submit next to the button, not above a screen of fields", () => {
    // The button is at the end of the form and the answer takes seconds (an SSH connection): with the notice
    // under the heading, nothing changed where the user was looking.
    actionStateMock.current = { error: "SSH 连接失败：认证被拒绝" };
    const { unmount } = render(<ServerCreateForm sshKeys={[]} />);
    const refusal = screen.getByRole("alert");
    const submit = screen.getByRole("button", { name: "检测连接并获取指纹" });
    expect(refusal).toHaveTextContent("SSH 连接失败：认证被拒绝");
    expect(screen.getByLabelText("标签").compareDocumentPosition(refusal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(refusal.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    unmount();

    actionStateMock.current = { success: "节点已纳管" };
    render(<ServerCreateForm sshKeys={[]} />);
    const done = screen.getByText("节点已纳管");
    expect(screen.getByLabelText("标签").compareDocumentPosition(done) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("links a ready Linux server to the command composer only with command permission", () => {
    actionStateMock.current = { success: "已保存", commandReady: true, serverId: "node/1" };
    const view = render(<ServerCreateForm sshKeys={[]} />);
    expect(screen.queryByRole("link", { name: "运行命令" })).toBeNull();
    view.rerender(<ServerCreateForm sshKeys={[]} canLaunchCommands />);
    expect(screen.getByRole("link", { name: "运行命令" })).toHaveAttribute("href", "/commands?serverId=node%2F1");
  });

  it("offers a port probe and Agent setup for direct Windows, without a command link", () => {
    actionStateMock.current = { success: "已保存", directRdp: true, serverId: "win" };
    render(<ServerCreateForm sshKeys={[]} canLaunchCommands />);
    expect(screen.getByRole("button", { name: "探测 RDP 端口" })).toHaveAttribute("type", "button");
    expect(screen.getByRole("button", { name: "切换到 Agent 以运行命令" })).toHaveAttribute("type", "button");
    expect(screen.queryByRole("link", { name: "运行命令" })).toBeNull();
  });

  it("shows the first observed host fingerprint without a copy-paste field", () => {
    actionStateMock.current = {
      error: "First connection requires confirming the SSH host fingerprint",
      hostKeySha256: "SHA256:first-probe",
    };

    render(<ServerCreateForm sshKeys={[]} />);

    expect(screen.getByText("SHA256:first-probe")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("SHA256:...")).not.toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: /我已通过独立渠道核对/ }),
    ).toBeRequired();
    expect(
      document.querySelector('input[name="approvedHostKeySha256"]'),
    ).toHaveValue("SHA256:first-probe");
    expect(
      screen.getByRole("button", { name: "确认指纹并保存" }),
    ).toBeInTheDocument();
  });

  it("restores endpoint and SSH key fields when fingerprint approval requires a second submit", async () => {
    const user = userEvent.setup();
    const view = render(
      <ServerCreateForm
        sshKeys={[{ id: "key-1", name: "key", fingerprint: "fp", description: null }]}
      />,
    );
    const form = document.querySelector('form:has(input[name="host"])') as HTMLFormElement;

    await user.type(screen.getByLabelText("服务器名称"), "production-vps");
    await user.type(screen.getByLabelText("IP / 主机名"), "203.0.113.104");
    await user.clear(screen.getByLabelText("端口"));
    await user.type(screen.getByLabelText("端口"), "48163");
    await user.selectOptions(screen.getByLabelText("SSH 密钥"), "key-1");
    fireEvent.submit(form);
    form.reset();

    actionStateMock.current = {
      error: "First connection requires confirming the SSH host fingerprint",
      hostKeySha256: "SHA256:verified",
    };
    view.rerender(
      <ServerCreateForm
        sshKeys={[{ id: "key-1", name: "key", fingerprint: "fp", description: null }]}
      />,
    );

    expect(screen.getByLabelText("服务器名称")).toHaveValue("production-vps");
    expect(screen.getByLabelText("IP / 主机名")).toHaveValue("203.0.113.104");
    expect(screen.getByLabelText("端口")).toHaveValue(48163);
    expect(screen.getByLabelText("SSH 密钥")).toHaveValue("key-1");
  });

  it("keeps a password in browser memory across fingerprint confirmation", async () => {
    const user = userEvent.setup();
    const view = render(<ServerCreateForm sshKeys={[]} />);
    const form = document.querySelector('form:has(input[name="host"])') as HTMLFormElement;
    await user.click(screen.getByRole("button", { name: "密码" }));
    await user.type(screen.getByLabelText("密码"), "temporary-secret");
    fireEvent.submit(form);
    form.reset();

    actionStateMock.current = {
      error: "First connection requires confirming the SSH host fingerprint",
      hostKeySha256: "SHA256:verified",
    };
    view.rerender(<ServerCreateForm sshKeys={[]} />);

    expect(screen.getByLabelText("密码")).toHaveValue("temporary-secret");
  });
});
