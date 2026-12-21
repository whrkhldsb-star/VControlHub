import { act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ServerAgentReinstall } from "../server-agent-reinstall";
import { WindowsAgentInstallPanel } from "../windows-agent-install-panel";

const state = vi.hoisted(() => ({ response: {} }));
vi.mock("../use-server-form", () => ({ useServerForm: () => [state.response, vi.fn()] }));
// The script Agent's controls, whatever native build the hub pins: windows-agent-choices.test.tsx covers that choice.
vi.mock("@/lib/server/agent/native-release-pin", () => ({ NATIVE_AGENT_PIN: null }));

describe("script Agent installation controls", () => {
  it("shows the actual loopback destination, credential risk and first connection before issuing a command", () => {
    const { container } = renderWithI18n(<WindowsAgentInstallPanel serverId="windows" agentVersion={null} agentOnline={false}
      agentLastSeenAt={null} agentLastError={null} canManageServers hub={{ origin: "http://127.0.0.1:3300", local: true }} />);
    expect(container).toHaveTextContent("http://127.0.0.1:3300");
    expect(container).toHaveTextContent("回环地址只适合同机安装");
    expect(container).toHaveTextContent("APP_BASE_URL");
    expect(container).toHaveTextContent("请勿转发");
    expect(container).toHaveTextContent("版本和最近连接时间");
    expect(container.querySelector("[data-agent-install-command]")).toBeNull();
  });

  it("removes an expired Windows command and lets the operator issue a new one", () => {
    vi.useFakeTimers();
    try {
      state.response = { installCommand: "PowerShell command", expiresAt: new Date(Date.now() + 1000).toISOString() };
      const { container } = renderWithI18n(<WindowsAgentInstallPanel serverId="windows" agentVersion={null} agentOnline={false}
        agentLastSeenAt={null} agentLastError={null} canManageServers />);
      expect(container.querySelector("[data-agent-install-command]")).toHaveTextContent("PowerShell command");
      act(() => vi.advanceTimersByTime(1001));
      expect(container.querySelector("[data-agent-install-command]")).toBeNull();
      expect(container.querySelector("form")).toBeInTheDocument();
    } finally {
      state.response = {};
      vi.useRealTimers();
    }
  });

  it.each(["2.0.0-dev", "2.1.0", "0.1.0"])("hides credential-rotating installers for native Agent %s", version => {
    const { container } = renderWithI18n(<>
      <ServerAgentReinstall serverId="linux" version={version} />
      <WindowsAgentInstallPanel serverId="windows" agentVersion={version} agentOnline
        agentLastSeenAt={null} agentLastError={null} canManageServers />
    </>);
    expect(container).toHaveTextContent(version);
    expect(container.querySelector("form")).toBeNull();
  });

  it.each([null, "1.4.0"])("keeps Linux setup and repair available for %s", version => {
    const { container } = renderWithI18n(<ServerAgentReinstall serverId="linux" version={version} />);
    expect(container.querySelector("form")).toBeInTheDocument();
  });
});
