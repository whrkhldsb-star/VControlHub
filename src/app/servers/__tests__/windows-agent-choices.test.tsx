import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

const mocks = vi.hoisted(() => ({ post: vi.fn(), pin: null as unknown }));
vi.mock("@/lib/http/api-client", async (original) => ({
  ...await original<typeof import("@/lib/http/api-client")>(), api: { post: mocks.post },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/server/agent/native-release-pin", () => ({ get NATIVE_AGENT_PIN() { return mocks.pin; } }));

import { WindowsAgentInstallPanel } from "../windows-agent-install-panel";

const PIN = {
  tag: "v9.8.7",
  windows: {
    amd64: { name: "vch-agent-windows-amd64.exe", size: 4096, sha256: "a".repeat(64) },
    arm64: { name: "vch-agent-windows-arm64.exe", size: 8192, sha256: "b".repeat(64) },
  },
};

function panel(props: { agentVersion?: string | null; agentOnline?: boolean } = {}) {
  return renderWithI18n(<WindowsAgentInstallPanel serverId="win" agentVersion={null} agentOnline={false} agentLastSeenAt={null}
    agentLastError={null} canManageServers hub={{ origin: "https://hub.example", local: false }} {...props} />);
}
const choices = (container: HTMLElement) => [...container.querySelectorAll("[data-agent-installer]")].map(node => node.getAttribute("data-agent-installer"));
const issued = (installCommand: string) => ({ success: "ok", installCommand, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() });

describe("Windows Agent choices", () => {
  beforeEach(() => {
    mocks.post.mockReset();
    mocks.pin = PIN;
  });

  it("recommends the native Agent once a build is pinned and asks the hub for its command", async () => {
    mocks.post.mockResolvedValueOnce(issued("native line"));
    const { container } = panel({ agentVersion: "1.5.6" });
    expect(container).toHaveTextContent("当前 Agent：脚本 Agent 1.5.6");
    expect(choices(container)).toEqual(["native", "script"]);
    expect(container).toHaveTextContent("原生 Agent（推荐）");
    expect(container).toHaveTextContent("下载 vch-agent/9.8.7");
    expect(container).toHaveTextContent("$env:VCH_AGENT_EXE");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "获取原生 Agent 安装命令" }));
    });
    expect(mocks.post).toHaveBeenCalledWith("/api/servers/win/agent", { operation: "native-install-command" }, expect.anything());
    expect(await screen.findByText("native line")).toBeInTheDocument();
    expect(container.querySelector("form")).toBeNull();
  });

  it("asks before it replaces an online Agent, then sends the choice it confirmed", async () => {
    mocks.post.mockResolvedValueOnce(issued("script line"));
    panel({ agentVersion: "1.5.6", agentOnline: true });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "获取脚本 Agent 安装命令" }));
    });
    expect(mocks.post).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "签发新命令" }));
    });
    expect(mocks.post).toHaveBeenCalledWith("/api/servers/win/agent", { operation: "install-command" }, expect.anything());
    expect(await screen.findByText("script line")).toBeInTheDocument();
  });

  it("offers only the native installer to a server that already runs the native Agent", () => {
    const { container } = panel({ agentVersion: "vch-agent/9.8.7", agentOnline: true });
    expect(container).toHaveTextContent("当前 Agent：原生 Agent vch-agent/9.8.7");
    expect(choices(container)).toEqual(["native"]);
  });

  it("folds the install instructions away while the pinned native Agent is online, and shows a command it issued", async () => {
    mocks.post.mockResolvedValueOnce(issued("native line"));
    const { container } = panel({ agentVersion: "vch-agent/9.8.7", agentOnline: true });
    const folded = container.querySelector("details")!;
    expect(folded).not.toHaveAttribute("open");
    expect(folded).toHaveTextContent("重新安装 Agent");
    expect(folded).toHaveTextContent("获取原生 Agent 安装命令");
    expect(container).not.toHaveTextContent("提供更新的");
    expect(screen.queryByRole("button", { name: /^更新到/ })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText("获取原生 Agent 安装命令")); });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "签发新命令" })); });
    expect((await screen.findByText("native line")).closest("details")).toBeNull();
  });

  it.each([
    ["offline", { agentVersion: "vch-agent/9.8.7", agentOnline: false }, false],
    ["offline and older than the pinned build", { agentVersion: "vch-agent/9.8.6", agentOnline: false }, true],
    ["the script Agent", { agentVersion: "1.5.7", agentOnline: true }, false],
  ])("shows them at once when the Agent is %s", (_case, props, older) => {
    const { container } = panel(props);
    expect(container.querySelector("details")).toBeNull();
    expect(screen.getByRole("button", { name: "获取原生 Agent 安装命令" })).toBeInTheDocument();
    // Only a connected Agent can fetch its successor.
    expect(screen.queryByRole("button", { name: /^更新到/ })).toBeNull();
    if (older) expect(container).toHaveTextContent("这个 Hub 提供更新的 vch-agent/9.8.7");
    else expect(container).not.toHaveTextContent("提供更新的");
  });

  it("updates a connected older native Agent with one click and says what happens next", async () => {
    mocks.post.mockRejectedValueOnce(new Error("更新没有开始")).mockResolvedValueOnce({ success: "正在替换" });
    const { container } = panel({ agentVersion: "vch-agent/9.8.6", agentOnline: true });
    const click = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "更新到 vch-agent/9.8.7" })); });
    await click();
    expect(await screen.findByRole("alert")).toHaveTextContent("更新没有开始");
    await click();
    expect(mocks.post).toHaveBeenLastCalledWith("/api/servers/win/agent", { operation: "update-native-agent" }, expect.anything());
    expect(await screen.findByText("正在替换")).toBeInTheDocument();
    expect(container.querySelector("details")).not.toHaveAttribute("open");
  });

  it("says the native program is not published yet and offers the script Agent as before", () => {
    mocks.pin = null;
    const { container } = panel();
    expect(container).toHaveTextContent("当前 Agent：尚未安装");
    expect(container).toHaveTextContent("原生 Agent 程序尚未发布到此 Hub");
    expect(choices(container)).toEqual([]);
    expect(screen.getByRole("button", { name: "获取 Agent 安装命令" })).toBeInTheDocument();
  });

  it("describes both choices in English", () => {
    const { container } = renderWithI18n(<WindowsAgentInstallPanel serverId="win" agentVersion="1.5.6" agentOnline={false} agentLastSeenAt={null}
      agentLastError={null} canManageServers />, { locale: "en" });
    expect(container).toHaveTextContent("Current Agent: Script Agent 1.5.6");
    expect(container).toHaveTextContent("Native Agent (recommended)");
    expect(container).toHaveTextContent("outbound HTTPS to the Hub and to GitHub");
    expect(screen.getByRole("button", { name: "Get script Agent install command" })).toBeInTheDocument();
  });
});
