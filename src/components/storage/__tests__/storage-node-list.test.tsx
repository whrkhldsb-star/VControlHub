import React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { post, refresh } = vi.hoisted(() => ({ post: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api: { post } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

vi.mock("../storage-node-edit-form", () => ({
  StorageNodeEditForm: () => React.createElement("div", null, "编辑表单") }));

vi.mock("../storage-node-delete-button", () => ({
  StorageNodeDeleteButton: () => React.createElement("button", { type: "button" }, "删除") }));

import { StorageNodeList } from "../storage-node-list";

describe("StorageNodeList health UI", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each([
    ["zh", "通过文件 Agent 代理访问"],
    ["en", "Proxied through the file Agent"],
  ] as const)("names the bound server and describes Agent access once in the %s browser", (locale, access) => {
    render(<StorageNodeList
      canManageNodes
      servers={[{ id: "agent", name: "Home server", host: "example.invalid" }]}
      nodes={[{
        id: "share", name: "Photos", serverId: "agent", driver: "AGENT", basePath: "/share",
        isDefault: false, connectionSummary: "", fileCount: 0,
        directAccess: { mode: "proxy", description: "", href: null },
      }]}
    />, { locale });
    expect(screen.getByText(access)).toBeVisible();
    expect(screen.getByText("Home server")).toBeVisible();
    expect(screen.queryByText(/backend\.fileAgent/)).toBeNull();
  });

  it("shows health status, last check time, latency, error summary and can trigger a manual check", async () => {
    post.mockResolvedValueOnce({ success: "存储节点健康检查完成：健康", health: { healthStatus: "HEALTHY" } });

    render(
      <StorageNodeList
        canManageNodes={true}
        servers={[]}
        nodes={[
          {
            id: "node-1",
            name: "远端素材库",
            driver: "SFTP",
            basePath: "/data/root",
            isDefault: false,
            connectionSummary: "SFTP 存储：root@example:22，根目录 /data/root",
            directAccess: { mode: "managed-download", description: "受控下载", href: null },
            fileCount: 3,
            healthStatus: "UNHEALTHY",
            lastHealthCheckAt: "2026-05-05T12:00:00.000Z",
            lastHealthLatencyMs: 321,
            lastHealthError: "connect ECONNREFUSED" },
        ]}
      />,
    );

    expect(screen.getByText("异常")).toBeInTheDocument();
    expect(screen.getByText("手动添加")).toBeInTheDocument();
    expect(screen.getByText(/最近检测/)).toBeInTheDocument();
    expect(screen.getByText(/321 毫秒/)).toBeInTheDocument();
    // The SSH message is told in words, as transfers and sync do; the message itself stays under Technical details.
    expect(screen.getByText("无法连接服务器的 SSH 服务。请检查服务器地址、SSH 端口和防火墙设置。")).toBeVisible();
    const technical = screen.getByText("connect ECONNREFUSED").closest("details");
    expect(technical).not.toHaveAttribute("open");
    expect(technical).toHaveTextContent("技术详情");

    fireEvent.click(screen.getByRole("button", { name: "立即检测" }));

    await waitFor(() => expect(post).toHaveBeenCalledWith("/api/storage/nodes/node-1/health", {}, { expectedTeamId: null }));
    await waitFor(() => expect(screen.getByText("存储节点健康检查完成：健康")).toBeInTheDocument());
    expect(refresh).toHaveBeenCalledOnce();
  });

  it.each([
    ["Timed out while waiting for handshake", "连接服务器的 SSH 服务超时。请检查服务器是否在线、SSH 端口和防火墙设置。"],
    ["Host denied (verification failed)", "服务器的 SSH 主机指纹验证失败。请向服务器管理员核对指纹后，在服务器详情中重新验证。"],
    ["All configured authentication methods failed", "服务器的 SSH 登录没有成功。请检查用户名，以及服务器所用的密钥或密码是否已配置且仍然有效。"],
  ])("explains the stored SSH failure %j in words", (error, explained) => {
    render(<StorageNodeList canManageNodes={false} servers={[]} nodes={[{
      id: "node-1", name: "远端素材库", driver: "SFTP", basePath: "/data", isDefault: false, connectionSummary: "",
      directAccess: { mode: "managed-download", description: "", href: null }, fileCount: 0,
      healthStatus: "UNHEALTHY", lastHealthError: error,
    }]} />);
    expect(screen.getByText(explained)).toBeVisible();
    expect(screen.getByText(error).closest("details")).not.toBeNull();
  });

  it("keeps a failure that is already a sentence for a person as it is", () => {
    render(<StorageNodeList canManageNodes={false} servers={[]} nodes={[{
      id: "node-1", name: "本地盘", driver: "LOCAL", basePath: "/data", isDefault: false, connectionSummary: "",
      directAccess: { mode: "managed-download", description: "", href: null }, fileCount: 0,
      healthStatus: "UNHEALTHY", lastHealthError: "本地存储根目录不是文件夹",
    }]} />);
    expect(screen.getByText("本地存储根目录不是文件夹").closest("details")).toBeNull();
    expect(screen.queryByText("技术详情")).toBeNull();
  });

  it("says why a check could not be made instead of taking the page down", async () => {
    // The action was awaited inside a transition with nothing to catch what it throws: a permission taken
    // away while the page was open, or no answer from the server, replaced the whole page with the error screen.
    post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(
      <StorageNodeList
        canManageNodes={true}
        servers={[]}
        nodes={[{ id: "node-1", name: "远端素材库", driver: "SFTP", basePath: "/data/root", isDefault: false, connectionSummary: "", directAccess: { mode: "managed-download", description: "受控下载", href: null }, fileCount: 3 }]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "立即检测" }));
    expect(await screen.findByText("无法连接到服务器，请检查网络后重试")).toBeInTheDocument();
    // The message is set inside the transition; the button gets its name back when the transition ends.
    await waitFor(() => expect(screen.getByRole("button", { name: "立即检测" })).toBeEnabled());

    post.mockRejectedValueOnce(Object.assign(new Error("Minified React error #441"), { digest: "FORBIDDEN" }));
    fireEvent.click(screen.getByRole("button", { name: "立即检测" }));
    expect(await screen.findByText("缺少权限")).toBeInTheDocument();
  });

  it("identifies a remote default as server-bound and hides its delete action", () => {
    render(
      <StorageNodeList
        canManageNodes
        servers={[]}
        nodes={[{
          id: "remote-default",
          name: "Remote default",
          driver: "SFTP",
          basePath: "/data",
          isDefault: true,
          serverId: "server-1",
          connectionSummary: "SFTP storage",
          directAccess: { mode: "managed-download", description: "Managed", href: null },
          fileCount: 0,
        }]}
      />,
    );

    expect(screen.getByText("服务器绑定")).toBeVisible();
    expect(screen.getByText("默认存储节点")).toBeVisible();
    expect(screen.queryByRole("button", { name: "删除" })).not.toBeInTheDocument();
  });
});
