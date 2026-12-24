// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildFileAgentConfig } from "@/lib/storage/file-agent-setup";
import { buildLinuxAgentUnit, buildWindowsAgentTask } from "@/lib/agent-install/service-templates";
import { buildUnifiedAgentConfig } from "../agent/unified-config";

const hub = "https://hub.example";
const control = { token: "vca_fixture" };
const files = [{ token: "vcf_fixture", root: "/srv/backups", writable: true }];

describe("native Agent configuration", () => {
  it("emits the Go control and file fields and keeps the legacy file format", () => {
    expect(JSON.parse(buildUnifiedAgentConfig({ hub: hub + "/", control }))).toEqual({ version: 2, hub, control });
    expect(JSON.parse(buildUnifiedAgentConfig({ hub, control, files }))).toEqual({ version: 2, hub, control, files });
    expect(JSON.parse(buildFileAgentConfig({ hub, ...files[0]! }))).toEqual({ hub, ...files[0] });
  });

  it.each(["hub.example", "http://hub.example", "https://user@hub.example", "https://hub.example/path", "https://hub.example/?x=1"])("refuses the hub address %s", (address) => {
    expect(() => buildUnifiedAgentConfig({ hub: address, control })).toThrow();
  });

  it.each(["vch-files", "vch-agent"] as const)("runs %s persistently without embedding its credential in commands", program => {
    const linux = buildLinuxAgentUnit(program);
    expect(linux).toContain(`ExecStart=/usr/local/bin/${program} -config /etc/vcontrolhub/`);
    expect(linux).toContain("Restart=always\nRestartSec=5");
    expect(linux).toContain("UMask=0077");
    expect(linux).toContain("NoNewPrivileges=true");
    const windows = buildWindowsAgentTask(program);
    expect(windows).toContain(`'${program}.exe'`);
    expect(windows).toContain("Protect-AgentPath $config $false");
    expect(windows).toContain("-AtStartup");
    expect(windows).toContain("-RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)");
    expect(windows).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero)");
    expect(linux + windows).not.toMatch(/vca_|vcf_|-allow-insecure-http/);
  });

  it("isolates only the files-only service from system writes and the host temp directory", () => {
    const unified = buildLinuxAgentUnit("vch-agent");
    const files = buildLinuxAgentUnit("vch-files");
    expect(unified).not.toMatch(/ProtectSystem=|PrivateTmp=/);
    expect(files).toContain("ProtectSystem=full");
    expect(files).toContain("PrivateTmp=true");
  });
});
