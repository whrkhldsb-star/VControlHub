// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildFileAgentConfig } from "@/lib/storage/file-agent-setup";
import {
  buildLinuxAgentRecoveryUnit, buildLinuxAgentUnit, buildLinuxAgentUpdateUnit, buildWindowsAgentTask,
} from "@/lib/agent-install/service-templates";
import { agentUpdateSource, buildUnifiedAgentConfig } from "../agent/unified-config";

const hub = "https://hub.example";
const control = { token: "vca_fixture" };
const files = [{ token: "vcf_fixture", root: "/srv/backups", writable: true }];
const update = {
  enabled: true, manifestUrl: "https://updates.example/releases/stable.json", channel: "stable",
  publicKeys: { main: Buffer.alloc(32, 7).toString("base64") },
  checkIntervalSeconds: 7200, serviceManager: "systemd" as const, serviceName: "vch-agent",
};

describe("native Agent configuration", () => {
  it("emits the Go control, file and pinned update policy fields and keeps the legacy file format", () => {
    expect(JSON.parse(buildUnifiedAgentConfig({ hub: hub + "/", control }))).toEqual({ version: 2, hub, control });
    expect(JSON.parse(buildUnifiedAgentConfig({ hub, control, files, update }))).toEqual({ version: 2, hub, control, files, update });
    expect(JSON.parse(buildFileAgentConfig({ hub, ...files[0]! }))).toEqual({ hub, ...files[0] });
  });

  it("refuses unpinned updates, invalid Ed25519 keys and untrusted origins", () => {
    const invalidPins: Record<string, string>[] = [{}, { main: Buffer.alloc(31).toString("base64") }];
    for (const publicKeys of invalidPins) {
      expect(() => buildUnifiedAgentConfig({ hub, control, update: { ...update, publicKeys } })).toThrow();
    }
    for (const manifestUrl of ["invalid", "http://example/manifest", "https://user@example/manifest", "https://example/manifest?token=x"]) {
      expect(agentUpdateSource.safeParse({ manifestUrl, channel: "stable", publicKeys: update.publicKeys }).success).toBe(false);
    }
    expect(() => buildUnifiedAgentConfig({ hub: hub + "/path", control })).toThrow();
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

  it("registers the update helper independently of the main Agent", () => {
    expect(buildLinuxAgentUpdateUnit()).toContain("-state-dir /var/lib/vch-agent -apply-update /usr/local/bin/vch-agent");
    expect(buildWindowsAgentTask("vch-agent", true)).toContain("-TaskName 'vch-agent-update'");
    expect(buildWindowsAgentTask("vch-files")).not.toContain("-apply-update");
  });

  it("runs Linux updates and recovery from the independent recovery copy, never the replaced executable", () => {
    const handover = "-config /etc/vcontrolhub/agent.json -state-dir /var/lib/vch-agent";
    const update = buildLinuxAgentUpdateUnit();
    expect(update).toContain(`ExecStart=/usr/local/bin/vch-agent-recovery ${handover} -apply-update /usr/local/bin/vch-agent\n`);
    expect(update).toMatch(/\[Unit\][^[]*\nOnFailure=vch-agent-recover\.service\n/);
    expect(update).toContain("Type=oneshot");
    expect(update).not.toContain("ExecStart=/usr/local/bin/vch-agent ");

    const recovery = buildLinuxAgentRecoveryUnit();
    expect(recovery).toContain(`ExecStart=/usr/local/bin/vch-agent-recovery ${handover} -recover-update /usr/local/bin/vch-agent\n`);
    expect(recovery).toContain("Type=oneshot");
    // Boot recovery: enabled at multi-user.target, skipped until the first update publishes the copy.
    expect(recovery).toContain("[Install]\nWantedBy=multi-user.target\n");
    expect(recovery).toContain("ConditionPathExists=/usr/local/bin/vch-agent-recovery\n");
    expect(recovery).not.toContain("-apply-update");
  });

  it("registers the Windows recovery task at startup and every 15 minutes on the same helper copy", () => {
    const script = buildWindowsAgentTask("vch-agent", true);
    expect(script).toContain("$recover = New-ScheduledTaskAction -Execute $helper -Argument ($arguments + ' -recover-update \"' + $binary + '\"')");
    expect(script).toContain("New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15))");
    expect(script).toMatch(/Register-ScheduledTask -TaskName 'vch-agent-recover' -Action \$recover -Trigger \$recoverTriggers .*-User 'SYSTEM' -RunLevel Highest/);
    // The recovery task is registered after the helper copy exists and before the Agent starts.
    expect(script.indexOf("Copy-Item -LiteralPath $binary -Destination $helper")).toBeLessThan(script.indexOf("'vch-agent-recover'"));
    expect(script.indexOf("'vch-agent-recover'")).toBeLessThan(script.indexOf("Start-ScheduledTask -TaskName $taskName"));
    expect(buildWindowsAgentTask("vch-agent")).not.toContain("-recover-update");
    expect(buildWindowsAgentTask("vch-files")).not.toContain("vch-agent-recover");
  });
});
