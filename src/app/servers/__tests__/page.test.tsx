import { configure, screen, waitFor, within } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/toast-provider";

const serviceMocks = vi.hoisted(() => ({
  listServerProfilesMock: vi.fn(),
  downWatchedServicesOf: vi.fn(async (_ids: string[]) => new Map<string, string[]>()),
  listOutdatedNativeAgents: vi.fn(async (): Promise<{ latest: string; servers: { id: string; name: string; online: boolean }[] } | null> => null),
}));

const defaultServer = {
  id: "srv_1",
  name: "hk-prod-1",
  host: "203.0.113.10",
  port: 22,
  username: "root",
  description: "primary node",
  tags: ["prod"],
  enabled: true,
  connectionType: "SSH_KEY",
  managementMode: "DIRECT",
  hasSshCredential: true,
  sshKey: { id: "key_1", name: "prod-root-key", fingerprint: "SHA256:abc" },
  storageNode: {
    id: "node_1",
    name: "香港媒体库",
    driver: "SFTP",
    isDefault: false,
    basePath: "/data/media",
  },
  targetCount: 2,
  pendingCommandCount: 1,
  latestCommands: [
    {
      id: "cmd_1",
      title: "Restart nginx",
      initiatedByType: "ASSISTANT",
      requestStatus: "PENDING_APPROVAL",
      targetStatus: "PENDING_APPROVAL",
      createdAt: new Date(),
    },
  ],
};

vi.mock("next/headers", () => ({
  cookies: vi.fn().mockResolvedValue({
    get: vi.fn().mockReturnValue({ value: "test-session-token" }),
  }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/servers",
}));

vi.mock("@/lib/auth/require-session", () => ({
  requireSession: vi.fn().mockResolvedValue({
    userId: "u_1",
    username: "admin",
    roles: ["admin"],
    mustChangePassword: false,
  }),
}));

vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn().mockReturnValue(true),
}));

vi.mock("../actions-form-options", () => ({
  getServerFormOptions: vi.fn().mockResolvedValue({
    sshKeys: [
      {
        id: "key_1",
        name: "prod-root-key",
        fingerprint: "SHA256:abc",
        description: null,
      },
    ],
  }),
}));

vi.mock("../server-create-form", () => ({
  ServerCreateForm: ({
    sshKeys,
  }: {
    sshKeys: Array<{ id: string; name: string }>;
  }) => (
    <div data-testid="server-create-form">表单密钥数：{sshKeys.length}</div>
  ),
}));

vi.mock("@/lib/http/api-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/http/api-client")>(),
  api: { get: vi.fn(), put: vi.fn() },
}));

vi.mock("../ssh-terminal-context", () => ({
  useSshTerminal: () => ({
    openTerminal: vi.fn(),
    isOpen: false,
    closeTerminal: vi.fn(),
    minimize: vi.fn(),
    restore: vi.fn(),
  }),
  useOptionalSshTerminal: () => ({ openTerminal: vi.fn(), openRemoteDesktop: vi.fn(), isOpen: false }),
}));

// The all-customers view of a platform administrator lists the customers a new VPS may be created for.
vi.mock("@/lib/team/service", () => ({
  currentCustomerLabel: async (session: { currentTeamId: string | null }) => ({ teamId: session.currentTeamId, name: null }),
}));
vi.mock("@/lib/user", () => ({ listLiveCustomerOptions: async () => [{ id: "team_a", name: "Acme" }] }));

vi.mock("@/lib/server/inventory", () => ({
  getServerInventory: async () => {
    const servers = await serviceMocks.listServerProfilesMock();
    return { servers, stats: { total: servers.length, matching: servers.length, online: 1, offline: 2, unmanageable: 0, unchecked: 0 }, query: { query: "", status: "all", mode: "all", page: 1 }, pageSize: 12 };
  },
}));
vi.mock("@/lib/server-services", () => ({ downWatchedServicesOf: serviceMocks.downWatchedServicesOf }));
vi.mock("@/lib/server/agent/outdated-agents", () => ({ listOutdatedNativeAgents: serviceMocks.listOutdatedNativeAgents }));

import { sessionHasPermission } from "@/lib/auth/authorization";
import { api, apiRequest } from "@/lib/http/api-client";

// 自动探测默认开启，进入 /servers 后会立即调用 /api/servers/monitor。
// 这里默认 mock /api/preferences 返回 autoProbeEnabled=false，让既有测试
// 聚焦在“手动探测 + 状态徽章”语义；单独的自动探测测试会显式打开。
function mockServerRequests(autoProbeEnabled: boolean) {
  vi.mocked(api.get).mockImplementation(async (url, init) => {
    if (init?.raw) return apiRequest<Response>(url, init);
    if (url.includes("/vps-backup/schedules")) return { schedules: [] };
    if (url.includes("/vps-backup/records")) return { records: [] };
    if (url.endsWith("/api/preferences")) return { autoProbeEnabled, autoProbeIntervalSec: 60 };
  });
}

beforeEach(() => mockServerRequests(false));

async function waitForAutoProbePreferences() {
  await waitFor(() => {
    expect(vi.mocked(api.get)).toHaveBeenCalledWith("/api/preferences");
  });
}

afterEach(() => {
  vi.mocked(api.get).mockReset();
});

import ServersPage from "../page";

// The details load their code when they are opened: a busy machine takes longer over it than one second.
configure({ asyncUtilTimeout: 5_000 });

function renderPage(ui: React.ReactElement) {
  return render(<ToastProvider>{ui}</ToastProvider>);
}

describe("ServersPage", () => {
  it("uses the same card and details dialog structure for Windows nodes", async () => {
    const user = userEvent.setup();
    serviceMocks.listServerProfilesMock.mockResolvedValueOnce([{
      ...defaultServer,
      id: "win_1",
      name: "win-node",
      operatingSystem: "WINDOWS",
      port: 3389,
      username: "Administrator",
      connectionType: "PASSWORD",
      managementMode: "DIRECT",
      sshKey: null,
      rdpDomain: "EXAMPLE",
    }]);

    renderPage(await ServersPage({}));
    await waitForAutoProbePreferences();
    const card = screen.getByRole("heading", { name: "win-node" }).closest("[data-server-card]");
    expect(card).toBeInTheDocument();
    expect(card).toHaveTextContent("Administrator@203.0.113.10:3389");
    expect(card).toHaveTextContent("EXAMPLE");
    expect(screen.queryByRole("button", { name: "编辑配置" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /查看详情/ }));
    const dialog = await screen.findByRole("dialog", { name: "win-node" });
    const details = await screen.findByRole("region", { name: "win-node 的详情" });
    expect(dialog).toHaveTextContent("RDP 直连");
    expect(dialog).not.toHaveTextContent("SSH 直连");
    // [G-06] In the order of a Linux server's: the actions first, then the state, then what is folded away.
    const row = within(details).getByRole("button", { name: /远程桌面/ });
    const state = within(details).getByText("状态与最近测量");
    expect(within(details).getByRole("button", { name: /win-node 的更多操作/ })).toBeInTheDocument();
    expect(row.compareDocumentPosition(state)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(within(details).getByRole("link", { name: "命令记录" })).toHaveAttribute("href", "/operation-tasks?q=win-node");
    expect(within(details).queryByRole("link", { name: "Docker" })).toBeNull();
    expect(within(details).getByText("诊断", { selector: "summary *" })).toBeInTheDocument();
  });

  it("answers whether the servers are all right: counts that filter, and a card that names its down watched services", async () => {
    serviceMocks.listServerProfilesMock.mockResolvedValueOnce([defaultServer, { ...defaultServer, id: "srv_2", name: "quiet-node" }]);
    serviceMocks.downWatchedServicesOf.mockResolvedValueOnce(new Map([[defaultServer.id, ["nginx.service", "napcat.service"]]]));

    renderPage(await ServersPage({}));
    await waitForAutoProbePreferences();

    const counts = screen.getByRole("region", { name: "已启用的服务器现在的状况" });
    expect(within(counts).getByRole("link", { name: /离线\s*2/ })).toHaveAttribute("href", "/servers?status=offline");
    expect(within(counts).getByRole("link", { name: /在线\s*1/ })).toHaveAttribute("href", "/servers?status=online");
    expect(within(counts).queryByText("未检测")).not.toBeInTheDocument();
    expect(screen.queryByText("服务器总数")).not.toBeInTheDocument();
    const line = screen.getByRole("link", { name: "关注的服务未运行：nginx.service、napcat.service" });
    expect(line).toHaveAttribute("href", `/servers/${defaultServer.id}/services`);
    // The card's most pressing line is as high as a thumb on a phone or a touch screen, as the menu's links are.
    expect(line).toHaveClass("max-lg:min-h-11", "any-pointer-coarse:min-h-11");
    expect(screen.getAllByRole("link", { name: /关注的服务未运行/ })).toHaveLength(1);
  });

  it("offers a newer Agent to whoever may change servers, and to nobody else", async () => {
    serviceMocks.listServerProfilesMock.mockResolvedValue([defaultServer]);
    serviceMocks.listOutdatedNativeAgents.mockResolvedValue({ latest: "vch-agent/9.9.9", servers: [{ id: "win", name: "win-1", online: true }] });
    const { unmount } = renderPage(await ServersPage({}));
    expect(screen.getByRole("button", { name: "更新 1 台" })).toBeInTheDocument();
    unmount();

    vi.mocked(sessionHasPermission).mockImplementation((_session, permission) => permission !== "server:write");
    renderPage(await ServersPage({}));
    expect(screen.queryByRole("button", { name: "更新 1 台" })).not.toBeInTheDocument();
    vi.mocked(sessionHasPermission).mockReturnValue(true);
    serviceMocks.listOutdatedNativeAgents.mockResolvedValue(null);
  });

  it("renders managed server cards and management form", async () => {
    serviceMocks.listServerProfilesMock.mockResolvedValueOnce([defaultServer]);

    renderPage(await ServersPage({}));
    await waitForAutoProbePreferences();

    expect(
      screen.getByRole("heading", { name: "服务器" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("searchbox", { name: "搜索名称、主机或标签" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "命令下发" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "审批与执行记录" })).toHaveAttribute(
      "href",
      "/requests",
    );
    expect(screen.getAllByText("hk-prod-1").length).toBeGreaterThan(0);
    expect(
      screen.getByRole("region", { name: "服务器状态总览" }),
    ).toBeInTheDocument();
    expect(screen.getByText("root@203.0.113.10:22")).toBeInTheDocument();
    expect(screen.getByText("SSH 密钥")).toBeInTheDocument();
    expect(screen.getByText("prod-root-key")).toBeInTheDocument();
    expect(screen.getByText("待审批")).toBeInTheDocument();
    expect(screen.getByText("1 条")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /查看详情/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /查看详情/ })).toHaveAttribute(
      "aria-controls",
      "server-details-srv_1",
    );
    expect(screen.getByRole("status", { name: "服务器实时状态：启用 · 待探测" })).toHaveTextContent("启用 · 待探测");
    expect(screen.getByText(/列表状态未代表 SSH\/SFTP\/直连实时在线/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "hk-prod-1 的详情" })).not.toBeInTheDocument();
    expect(screen.queryByText("连接与状态")).not.toBeInTheDocument();
    expect(screen.queryByText("最近命令投递")).not.toBeInTheDocument();
    expect(screen.queryByText("操作与资源")).not.toBeInTheDocument();
    expect(screen.queryByText("节点操作")).not.toBeInTheDocument();
    expect(screen.queryByText("关联资源")).not.toBeInTheDocument();
    expect(screen.queryByTestId("server-create-form")).not.toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "添加服务器" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "添加密钥" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "批量操作" }),
    ).toBeInTheDocument();
  });

  it("expands a VPS details region with service-health guidance and readable status context", async () => {
    const user = userEvent.setup();
    serviceMocks.listServerProfilesMock.mockResolvedValueOnce([defaultServer]);

    renderPage(await ServersPage({}));
    await waitForAutoProbePreferences();
    await user.click(screen.getByRole("button", { name: /查看详情/ }));

    // Details should open as a body-level dialog only (not an in-card expansion).
    expect(
      await screen.findByRole("dialog", { name: "hk-prod-1" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("region", { name: "hk-prod-1 的详情" }),
    ).toBeInTheDocument();
    // [F-06] What one comes for first: the state, said once, with the way to this server's pages; the rest folded.
    expect(await screen.findByText("状态与最近测量")).toBeInTheDocument();
    expect(screen.getAllByText(/“启用”只表示/)).toHaveLength(1);
    expect(screen.getByRole("link", { name: "命令记录" })).toHaveAttribute("href", "/operation-tasks?q=hk-prod-1");
    expect(screen.getByRole("link", { name: "文件" })).toHaveAttribute("href", "/files?nodeId=node_1");
    expect(screen.queryByRole("link", { name: "查看实时监控 JSON" })).toBeNull();
    for (const title of ["服务器远程备份", "直连访问", "诊断"]) expect(screen.getByText(title, { selector: "summary *" })).toBeInTheDocument();
    expect(screen.getByText("SSH 交互连接")).toBeInTheDocument();
    expect(screen.getByText("SFTP / 文件管理")).toBeInTheDocument();
    expect(screen.getByText("Agent 文件直连")).toBeInTheDocument();
    expect(screen.getByText("命令审批队列")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "打开相关入口" })[0]).toHaveAttribute(
      "href",
      "/files?nodeId=node_1",
    );
    expect(screen.getByText("1 条待处理")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "运行实时探测" })).toBeInTheDocument();
    expect(screen.getAllByText("prod-root-key").length).toBeGreaterThan(1);
  });

  it("runs realtime diagnostics from the server card and renders monitor results", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/vps-backup/schedules")) {
        return { ok: true, json: async () => ({ schedules: [] }) };
      }
      if (url.includes("/vps-backup/records")) {
        return { ok: true, json: async () => ({ records: [] }) };
      }
      return {
        ok: true,
        json: async () => ({
          cpu: { usagePercent: 12.5 },
          memory: { usagePercent: 48.2 },
          disk: [{ mount: "/", usagePercent: 71 }],
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    serviceMocks.listServerProfilesMock.mockResolvedValueOnce([defaultServer]);

    renderPage(await ServersPage({}));
    await waitForAutoProbePreferences();
    await user.click(screen.getByRole("button", { name: /查看详情/ }));
    await user.click(screen.getByRole("button", { name: "运行实时探测" }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/servers/monitor?serverId=srv_1",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect((await screen.findAllByText(/探测成功：CPU 12.5% · 内存 48.2% · 磁盘（\/）71%/)).length).toBeGreaterThan(0);
    vi.unstubAllGlobals();
  });

  it("shows realtime diagnostic failures without hiding the guidance", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/vps-backup/schedules")) {
        return { ok: true, json: async () => ({ schedules: [] }) };
      }
      if (url.includes("/vps-backup/records")) {
        return { ok: true, json: async () => ({ records: [] }) };
      }
      return {
        ok: true,
        json: async () => ({ error: "连接失败: timeout" }),
      };
    }));
    serviceMocks.listServerProfilesMock.mockResolvedValueOnce([defaultServer]);

    renderPage(await ServersPage({}));
    await waitForAutoProbePreferences();
    await user.click(screen.getByRole("button", { name: /查看详情/ }));
    await user.click(screen.getByRole("button", { name: "运行实时探测" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("失败：连接失败: timeout");
    expect(screen.getByText("状态与最近测量")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("renders password-connected server without ssh key metadata", async () => {
    serviceMocks.listServerProfilesMock.mockResolvedValueOnce([
      {
        ...defaultServer,
        id: "srv_2",
        name: "local-node",
        host: "127.0.0.1",
        description: null,
        tags: [],
        sshKey: null,
        storageNode: null,
        targetCount: 0,
        pendingCommandCount: 0,
        latestCommands: [],
      },
    ]);

    renderPage(await ServersPage({}));
    await waitForAutoProbePreferences();

    expect(screen.getAllByText("local-node").length).toBeGreaterThan(0);
    expect(screen.queryByText("未绑定")).not.toBeInTheDocument();
    expect(screen.getAllByText("未配置").length).toBeGreaterThan(0);
    expect(
      screen.getByRole("button", { name: /查看详情/ }),
    ).toBeInTheDocument();
  });

  it("auto-probes enabled servers on mount when 自动探测 is on", async () => {
    // 强制开启自动探测: mock /api/preferences 返回 enabled=true
    mockServerRequests(true);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        cpu: { usagePercent: 7.7 },
        memory: { usagePercent: 33.3 },
        disk: [{ mount: "/", usagePercent: 42 }],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    serviceMocks.listServerProfilesMock.mockResolvedValueOnce([defaultServer]);

    renderPage(await ServersPage({}));
    await waitForAutoProbePreferences();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/servers/monitor?serverId=srv_1",
        expect.objectContaining({ cache: "no-store" }),
      );
    });

    // 状态徽章应当从“启用 · 待探测”过渡到“在线 · …”（成功路径）
    await waitFor(() => {
      expect(
        screen.getByRole("status", { name: /服务器实时状态：在线/ }),
      ).toBeInTheDocument();
    });

    vi.unstubAllGlobals();
  });

  it("does not surface the page-level auto-probe controls (they moved to /preferences)", async () => {
    serviceMocks.listServerProfilesMock.mockResolvedValueOnce([]);

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    renderPage(await ServersPage({}));
    await waitForAutoProbePreferences();
    expect(screen.getByTestId("server-create-form")).toBeInTheDocument();
    expect(screen.queryByText("VPS 状态优先")).not.toBeInTheDocument();

    // 等 hydrate 完
    await waitFor(() => {
      // /servers 页面已经不再渲染 auto-probe checkbox / combobox
      expect(
        screen.queryByRole("checkbox", { name: "启用 VPS 自动探测" }),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.queryByRole("combobox", { name: "自动探测间隔" }),
    ).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
