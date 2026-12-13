import { describe, expect, it } from "vitest";
import { buildFileAgentCommands, FILE_AGENT_CONFIG_PATH, fileAgentInstance, shortNodeId } from "@/lib/storage/file-agent-setup";

/**
 * Every standalone file Agent used one service name and one configuration path. Setting up a second share on the
 * same host overwrote the first share's configuration and restarted its service with the second share's token.
 */
describe("standalone file Agents for several shares on one host", () => {
  const pairing = { hub: "https://hub.example.com", token: "vcf_first", root: "/srv/first", writable: false };

  it("names each node's share with a short, stable, file-name-safe suffix", () => {
    expect(shortNodeId("cmabc123node0001")).toMatch(/^[a-f0-9]{8}$/);
    expect(shortNodeId("cmabc123node0001")).toBe(shortNodeId("cmabc123node0001"));
    expect(shortNodeId("cmabc123node0001")).not.toBe(shortNodeId("cmabc123node0002"));
    expect(fileAgentInstance("linux")).toEqual({ name: "vch-files", suffix: "", configPath: FILE_AGENT_CONFIG_PATH.linux });
    const suffix = "-" + shortNodeId("node-a");
    expect(fileAgentInstance("linux", "node-a")).toEqual({ name: "vch-files" + suffix, suffix, configPath: `/etc/vcontrolhub/file-agent${suffix}.json` });
    expect(fileAgentInstance("windows", "node-a").configPath).toBe(`%ProgramFiles%\\VControlHub\\file-agent${suffix}.json`);
  });

  it("gives a Linux share its own unit and configuration", () => {
    const first = buildFileAgentCommands({ ...pairing, platform: "linux", nodeId: "node-a" });
    const second = buildFileAgentCommands({ ...pairing, token: "vcf_second", root: "/srv/second", platform: "linux", nodeId: "node-b" });
    for (const [commands, node] of [[first, "node-a"], [second, "node-b"]] as const) {
      const { name, configPath } = fileAgentInstance("linux", node);
      expect(commands).toContain(`install -m 0640 -o root -g vch-files /dev/stdin ${configPath} <<'VCH_FILE_AGENT'`);
      expect(commands).toContain(`cat > /etc/systemd/system/${name}.service <<'VCH_UNIT'`);
      expect(commands).toContain(`ExecStart=/usr/local/bin/vch-files -config ${configPath}`);
      expect(commands).toContain(`systemctl enable ${name}.service\nsystemctl restart ${name}.service`);
    }
    // The second share's commands never name the first share's service or configuration.
    const firstInstance = fileAgentInstance("linux", "node-a");
    expect(second).not.toContain(firstInstance.configPath);
    expect(second).not.toContain(`${firstInstance.name}.service`);
    expect(second).not.toMatch(/\/etc\/vcontrolhub\/file-agent\.json|vch-files\.service/);
  });

  it("gives a Windows share its own task, program copy and configuration", () => {
    const { suffix } = fileAgentInstance("windows", "node-b");
    const commands = buildFileAgentCommands({ ...pairing, root: "E:\\Archive", platform: "windows", nodeId: "node-b" });
    expect(commands).toContain(`$taskName = 'vch-files${suffix}'`);
    expect(commands).toContain(`$binary = Join-Path $dir 'vch-files${suffix}.exe'`);
    expect(commands).toContain(`$config = Join-Path $dir 'file-agent${suffix}.json'`);
    expect(commands).toContain("Copy-Item -LiteralPath '.\\vch-files.exe' -Destination $binary");
    expect(commands).not.toMatch(/'vch-files'|'vch-files\.exe'|'file-agent\.json'/);
    // The account it runs as is stated, with the boundary that keeps it to the configured root.
    expect(commands).toContain("# The task runs as SYSTEM");
    expect(commands).toContain("-User 'SYSTEM' -RunLevel Highest");
  });

  it("keeps the names of a share set up without a node id", () => {
    const commands = buildFileAgentCommands({ ...pairing, platform: "windows" });
    expect(commands).toContain("$taskName = 'vch-files'");
    expect(commands).toContain("$config = Join-Path $dir 'file-agent.json'");
  });
});
