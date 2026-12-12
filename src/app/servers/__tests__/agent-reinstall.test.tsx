import { describe, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { ServerAgentReinstall } from "../server-agent-reinstall";
import { WindowsAgentInstallPanel } from "../windows-agent-install-panel";

vi.mock("../use-server-form", () => ({ useServerForm: () => [{}, vi.fn()] }));

describe("script Agent installation controls", () => {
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
