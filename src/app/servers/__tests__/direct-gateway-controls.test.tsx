import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { renderWithI18n as render, renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import userEvent from "@testing-library/user-event";

import { ServerCreateForm } from "../server-create-form";
import { ServerCardActions } from "../server-card-actions";
import { ServerCardEditForm } from "../server-card-edit-form";

const { refreshMock, actionStateOverrides, sent } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
  actionStateOverrides: [] as unknown[],
  /** What was sent, as [form, fields]. */
  sent: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

// The states a test pushes are, in order, the toggle, delete, update and direct-gateway forms': each re-render reads the same ones.
vi.mock("../use-server-form", () => ({
  useServerForm: (kind: "toggle" | "delete" | "update" | "direct-gateway") => [actionStateOverrides[{ toggle: 0, delete: 1, update: 2, "direct-gateway": 3 }[kind]] ?? {},
    async (data: FormData) => { sent(kind, Object.fromEntries(data)); }, vi.fn()],
}));

/** The profile's changes stand in the server's "⋯" menu. */
async function chooseFromMenu(name: string, user = userEvent.setup()) {
  await user.click(screen.getByRole("button", { name: /的更多操作|More actions for/ }));
  await user.click(await screen.findByRole("menuitem", { name }));
}

vi.mock("@/components/submit-button", () => ({
  SubmitButton: ({
    children,
    className,
    name,
    value,
  }: {
    children: React.ReactNode;
    className?: string;
    name?: string;
    value?: string;
  }) => (
    <button type="submit" className={className} name={name} value={value}>
      {children}
    </button>
  ),
}));

const { openTerminal, openRemoteDesktop } = vi.hoisted(() => ({ openTerminal: vi.fn(), openRemoteDesktop: vi.fn() }));
vi.mock("../ssh-terminal-context", () => ({
  useOptionalSshTerminal: () => ({ openRemoteDesktop }),
  useSshTerminal: () => ({
    openTerminal,
    isOpen: false,
  }),
}));

describe("server direct gateway controls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionStateOverrides.length = 0;
  });

  it("lets users choose global target direct access while adding a server, defaulting to website relay", () => {
    render(
      <ServerCreateForm
        sshKeys={[
          {
            id: "key_1",
            name: "root key",
            fingerprint: "SHA256:abc",
            description: null,
          },
        ]}
      />,
    );

    const checkbox = screen.getByRole("checkbox", {
      name: /启用目标直连（Agent 文件能力）/,
    });
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toHaveAttribute("name", "enableDirectGateway");
    // The switch is named by its title alone, and no label holds another: one <label> around the whole
    // block made a click on a hint tick the box and nested the labels of the two fields below.
    expect(checkbox).toHaveAccessibleName("启用目标直连（Agent 文件能力）");
    expect(document.querySelector("label label")).toBeNull();
    expect(checkbox.closest("label")).toBeNull();
    expect(screen.getByText(/默认由网站中转文件流量/)).toBeInTheDocument();
    expect(screen.getByLabelText("用户名")).toHaveValue("root");
  });

  it("shows a precise switch to install the direct gateway when currently using website relay", () => {
    render(
      <ServerCardActions
        serverId="srv_1"
        serverName="prod"
        host="203.0.113.10"
        port={22}
        enabled={true}
        canManageServers
        directGateway={{
          enabled: false,
          publicUrl: null,
          port: 0,
        }}
      />,
    );

    expect(screen.getByText("直连状态：网站中转")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "启用目标直连" }),
    ).toBeInTheDocument();
    expect(
      document.querySelector('button[name="enabledDirectGateway"]'),
    ).toHaveAttribute("value", "true");
  });

  it("shows a precise switch to uninstall the direct gateway when direct access is enabled", () => {
    render(
      <ServerCardActions
        serverId="srv_1"
        serverName="prod"
        host="203.0.113.10"
        port={22}
        enabled={true}
        canManageServers
        directGateway={{
          enabled: true,
          publicUrl: "http://203.0.113.10:31888",
          port: 31888,
        }}
      />,
    );

    expect(screen.getByText("直连状态：目标机直连")).toBeInTheDocument();
    expect(screen.getByText("http://203.0.113.10:31888")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "切回网站中转" }),
    ).toBeInTheDocument();
    expect(
      document.querySelector('button[name="enabledDirectGateway"]'),
    ).toHaveAttribute("value", "false");
  });

  it("allows verification of a previously deployed gateway whose URL was already cleared", () => {
    render(<ServerCardActions serverId="srv_1" serverName="prod" host="203.0.113.10" port={22}
      enabled canManageServers directGateway={{ enabled: false, needsStopConfirmation: true, publicUrl: null, port: 0 }} />);
    const form = screen.getByRole("form", { name: "目标服务器直连网关控制" }) as HTMLFormElement;
    const stop = screen.getByRole("button", { name: "停止远端网关并确认退出" });
    const enable = screen.getByRole("button", { name: "启用目标直连" });
    expect(new FormData(form, stop).get("enabledDirectGateway")).toBe("false");
    expect(new FormData(form, enable).get("enabledDirectGateway")).toBe("true");
  });

  it("shows direct gateway eligibility and recovery guidance with accessible status", () => {
    render(
      <ServerCardActions
        serverId="srv_1"
        serverName="prod"
        host="203.0.113.10"
        port={22}
        enabled={true}
        canManageServers
        directGateway={{
          enabled: false,
          publicUrl: null,
          port: 0,
        }}
      />,
    );

    expect(
      screen.getByRole("form", { name: "目标服务器直连网关控制" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("直连状态：网站中转");
    expect(screen.getByText(/服务器必须绑定 SFTP 存储节点/)).toBeInTheDocument();
    expect(screen.getByText(/失败时仍保持网站中转/)).toBeInTheDocument();
  });

  it("shows direct gateway public URL as a probe link and recovery guidance when enabled", () => {
    render(
      <ServerCardActions
        serverId="srv_1"
        serverName="prod"
        host="203.0.113.10"
        port={22}
        enabled={true}
        canManageServers
        directGateway={{
          enabled: true,
          publicUrl: "http://203.0.113.10:31888",
          port: 31888,
        }}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("直连状态：目标机直连");
    expect(
      screen.getByRole("link", { name: "http://203.0.113.10:31888" }),
    ).toHaveAttribute("href", "http://203.0.113.10:31888");
    expect(screen.getByText(/入口仍在监听 31888/)).toBeInTheDocument();
  });

  it("announces direct gateway action errors without implying success", () => {
    actionStateOverrides.push(
      { error: undefined, success: undefined, relatedStorageCount: undefined },
      { error: undefined, success: undefined, relatedStorageCount: undefined },
      { error: undefined, success: undefined, relatedStorageCount: undefined },
      {
        error: "目标服务器直连只能启用于已绑定 SFTP 存储节点的 VPS。",
        success: undefined,
        relatedStorageCount: undefined,
      },
    );

    render(
      <ServerCardActions
        serverId="srv_1"
        serverName="prod"
        host="203.0.113.10"
        port={22}
        enabled={true}
        canManageServers
        directGateway={{
          enabled: false,
          publicUrl: null,
          port: 0,
        }}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "目标服务器直连只能启用于已绑定 SFTP 存储节点的 VPS。",
    );
    expect(screen.queryByText(/已启用目标服务器直连/)).not.toBeInTheDocument();
  });

  it("looks the server's references up as soon as deleting is chosen, and closes on cancel", async () => {
    const user = userEvent.setup();
    actionStateOverrides.push(
      { error: undefined, success: undefined, relatedStorageCount: undefined },
      { error: undefined, success: undefined, relatedStorageCount: 2 },
      { error: undefined, success: undefined, relatedStorageCount: undefined },
    );

    render(
      <ServerCardActions
        serverId="srv_1"
        serverName="prod"
        host="203.0.113.10"
        port={22}
        enabled={true}
        canManageServers
      />,
    );

    await chooseFromMenu("删除服务器", user);
    expect(sent.mock.calls).toEqual([["delete", { serverId: "srv_1" }]]);
    await user.click(within(screen.getByRole("group", { name: "确认删除“prod”？" })).getByRole("button", { name: "取消" }));

    expect(screen.queryByRole("group", { name: "确认删除“prod”？" })).toBeNull();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it("requires typed VPS name confirmation before destructive delete", async () => {
    actionStateOverrides.push(
      { error: undefined, success: undefined, relatedStorageCount: undefined },
      { error: undefined, success: undefined, relatedStorageCount: 2 },
      { error: undefined, success: undefined, relatedStorageCount: undefined },
    );

    render(
      <ServerCardActions
        serverId="srv_1"
        serverName="prod"
        host="203.0.113.10"
        port={22}
        enabled={true}
        canManageServers
      />,
    );

    await chooseFromMenu("删除服务器");
    // The inline confirm is a labelled group, not a false modal (a11y fix:
    // it has no focus trap/overlay, so role="alertdialog"+aria-modal was wrong).
    expect(screen.getByRole("group", { name: "确认删除“prod”？" })).toBeInTheDocument();
    expect(
      screen.getByLabelText("输入服务器名称“prod”确认删除"),
    ).toBeInTheDocument();
    expect(screen.getByText(/删除成功后服务器会从服务器列表移除/)).toBeInTheDocument();
  });

  it("renders destructive-delete confirmation in English when locale is en", async () => {
    actionStateOverrides.push(
      { error: undefined, success: undefined, relatedStorageCount: undefined },
      { error: undefined, success: undefined, relatedStorageCount: 2 },
      { error: undefined, success: undefined, relatedStorageCount: undefined },
    );

    renderWithI18n(
      <ServerCardActions
        serverId="srv_1"
        serverName="prod"
        host="203.0.113.10"
        port={22}
        enabled={true}
        canManageServers
      />,
      { locale: "en" },
    );

    await chooseFromMenu("Delete server");
    expect(
      screen.getByRole("group", { name: "Delete “prod”?" }),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("Type server name “prod” to confirm delete"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
  });

  it.each(["LINUX", "WINDOWS"] as const)("guards both closing and connecting while editing %s", async operatingSystem => {
    const user = userEvent.setup();
    const close = vi.fn();
    const closeGuard = createRef<(action: () => void) => void>();
    render(<ServerCardActions serverId="srv_1" serverName="node" host="198.51.100.45" port={22}
      enabled canManageServers canUseSshTerminal operatingSystem={operatingSystem} onSshConnect={close} closeGuard={closeGuard} />);
    await chooseFromMenu("编辑服务器", user);
    await user.type(screen.getByLabelText("服务器名称"), "-draft");
    act(() => closeGuard.current?.(close));
    await user.click(screen.getByRole("button", { name: "继续编辑" }));
    expect(screen.getByLabelText("服务器名称")).toHaveValue("node-draft");
    const protocol = operatingSystem === "WINDOWS" ? "rdp" : "ssh";
    const connect = operatingSystem === "WINDOWS" ? openRemoteDesktop : openTerminal;
    await user.click(document.querySelector(`[data-server-connection="${protocol}"]`)!);
    expect(close).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "放弃并离开" }));
    expect(close).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("keeps hidden Windows SFTP fields out of an ordinary profile edit", async () => {
    const user = userEvent.setup();
    render(<ServerCardActions serverId="srv_1" serverName="node" host="198.51.100.45" port={3389}
      enabled canManageServers canUseSshTerminal operatingSystem="WINDOWS" storageNodeId="masked" storagePath="" />);
    await chooseFromMenu("编辑服务器", user);
    expect(document.querySelector('[name="windowsSftpEnabled"]')).not.toBeChecked();
    expect(document.querySelector('[name="windowsSftpUsername"]')).toBeNull();
  });

  it("displays a Windows shell without disclosing its storage node", () => {
    render(<ServerCardActions serverId="srv_1" serverName="node" host="198.51.100.45" port={3389}
      enabled canUseSshTerminal windowsSshAvailable operatingSystem="WINDOWS" />);
    expect(document.querySelector('[data-server-connection="ssh"]')).toBeInTheDocument();
  });

  it.each([null, "unusable"])("offers only remote desktop when Windows SSH is unavailable (binding %s)", storageNodeId => {
    render(<ServerCardActions serverId="srv_1" serverName="node" host="198.51.100.45" port={3389}
      enabled canUseSshTerminal operatingSystem="WINDOWS" storageNodeId={storageNodeId} windowsSshAvailable={false} />);
    expect(document.querySelector('[data-server-connection="rdp"]')).toBeVisible();
    expect(document.querySelector('[data-server-connection="ssh"]')).not.toBeInTheDocument();
  });

  it("offers an edit form for managed VPS nodes", async () => {
    const user = userEvent.setup();
    render(
      <ServerCardActions
        serverId="srv_1"
        serverName="hk-node-01"
        host="198.51.100.45"
        port={22}
        enabled={true}
        canManageServers
        username="root"
        connectionType="PASSWORD"
        description="old desc"
        tags={["cy"]}
      />,
    );

    await chooseFromMenu("编辑服务器", user);

    expect(
      screen.getByRole("form", { name: "编辑服务器" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("服务器名称")).toHaveValue("hk-node-01");
    expect(screen.getByLabelText("IP / 域名")).toHaveValue("198.51.100.45");
    expect(screen.getByLabelText("SSH 端口")).toHaveValue(22);
    expect(screen.getByLabelText("用户名")).toHaveValue("root");
    expect(screen.getByLabelText("新密码（留空保持不变）")).toHaveValue("");
    expect(screen.getByText(/修改 SSH 连接信息后，系统会显示新主机指纹/)).toBeInTheDocument();
    expect(screen.queryByText("本次连接观测到的指纹")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "保存并校验连接" }),
    ).toBeInTheDocument();
  });

  it("shows the probed SSH host fingerprint for explicit confirmation", () => {
    render(
      <ServerCardEditForm
        serverId="srv_1"
        serverName="hk-node-01"
        host="198.51.100.45"
        port={22}
        username="root"
        connectionType="PASSWORD"
        description={null}
        tags={[]}
        costAutoSync={false}
        costMonthlyAmount={null}
        costCurrency="CNY"
        costProvider={null}
        costLastSyncedAt={null}
        editAction={vi.fn()}
        editState={{
          error:
            "First connection requires confirming the SSH host fingerprint: SHA256:probed-from-server",
          hostKeySha256: "SHA256:probed-from-server",
        }}
      />,
    );

    expect(screen.getByText("SHA256:probed-from-server")).toBeInTheDocument();
    expect(screen.getByText("本次连接观测到的指纹")).toBeInTheDocument();
    const approval = document.querySelector(
      'input[name="approvedHostKeySha256"]',
    );
    expect(approval).toHaveAttribute("type", "hidden");
    expect(approval).toHaveValue("SHA256:probed-from-server");
    expect(
      screen.getByRole("checkbox", { name: /我已通过独立渠道核对/ }),
    ).toBeRequired();
    expect(
      screen.getByRole("button", { name: "确认指纹并保存" }),
    ).toBeInTheDocument();
  });

  it("requires fingerprint confirmation before enabling a disabled VPS", () => {
    actionStateOverrides.push(
      {
        error: "First connection requires confirming the SSH host fingerprint",
        hostKeySha256: "SHA256:enable-probe",
      },
      { error: undefined, success: undefined },
      { error: undefined, success: undefined },
    );

    render(
      <ServerCardActions
        serverId="srv_draft"
        serverName="pending-node"
        host="203.0.113.104"
        port={22}
        enabled={false}
        canManageServers
      />,
    );

    expect(screen.getByText("SHA256:enable-probe")).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: /我已核对并信任/ }),
    ).toBeRequired();
    expect(
      screen.getByRole("button", { name: "确认指纹并启用" }),
    ).toBeInTheDocument();
  });
});

describe("a server's actions in its details", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actionStateOverrides.length = 0;
  });

  it("[F-06] stands in one row: open it, run a command, and the profile's changes behind ⋯ with the dangerous ones last", async () => {
    const user = userEvent.setup();
    render(<ServerCardActions serverId="srv_1" serverName="prod" host="203.0.113.10" port={22} enabled canManageServers canTransfer
      canUseSshTerminal commandHref="/commands?serverId=srv_1" />);
    expect(screen.getByRole("link", { name: "运行命令" })).toHaveAttribute("href", "/commands?serverId=srv_1");
    // Nothing destructive stands open before it is chosen.
    expect(screen.queryByRole("button", { name: "删除服务器" })).toBeNull();
    expect(screen.queryByRole("button", { name: "停用服务器" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /的更多操作/ }));
    const items = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(items).toEqual(["编辑服务器", "重新验证主机指纹", "转移到其他客户", "停用服务器", "删除服务器"]);
  });

  it("leads to the server's services from the same row, for a reader as well, and not for a disabled server", () => {
    const props = { serverId: "srv_1", serverName: "prod", host: "203.0.113.10", port: 22, canManageServers: false, servicesHref: "/servers/srv_1/services" };
    const { rerender } = render(<ServerCardActions {...props} enabled />);
    expect(screen.getByRole("link", { name: "服务" })).toHaveAttribute("href", "/servers/srv_1/services");
    rerender(<ServerCardActions {...props} enabled={false} />);
    expect(screen.queryByRole("link", { name: "服务" })).toBeNull();
  });

  it("[G-08] asks before it disables, and says what stops", async () => {
    const user = userEvent.setup();
    render(<ServerCardActions serverId="srv_1" serverName="prod" host="203.0.113.10" port={22} enabled canManageServers />);
    await chooseFromMenu("停用服务器", user);
    const dialog = screen.getByRole("dialog", { name: "停用“prod”？" });
    expect(dialog).toHaveTextContent("资料会保留，可以随时再启用。");
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(sent).not.toHaveBeenCalled();
    await chooseFromMenu("停用服务器", user);
    await user.click(within(screen.getByRole("dialog", { name: "停用“prod”？" })).getByRole("button", { name: "停用服务器" }));
    expect(sent.mock.calls).toEqual([["toggle", { serverId: "srv_1", enabled: "false" }]]);
    expect(screen.queryByRole("dialog", { name: "停用“prod”？" })).toBeNull();
  });

  it("[G-08] enables with the menu's press alone and leaves no opposite button in its place", async () => {
    const user = userEvent.setup();
    actionStateOverrides.push({ success: "服务器状态已更新。" });
    const props = { serverId: "srv_1", serverName: "prod", host: "203.0.113.10", port: 22, canManageServers: true };
    const { rerender } = render(<ServerCardActions {...props} enabled={false} />);
    await chooseFromMenu("启用服务器", user);
    expect(sent.mock.calls).toEqual([["toggle", { serverId: "srv_1", enabled: "true" }]]);
    rerender(<ServerCardActions {...props} enabled />);
    expect(screen.getByText("服务器状态已更新。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /停用服务器|启用服务器/ })).toBeNull();
  });
});
