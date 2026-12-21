/** @vitest-environment node */
import { windowsAgentSelfRemoval } from "../agent-lifecycle-scripts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  serverFindUnique: vi.fn(),
  serverUpdate: vi.fn(),
  slotUpsert: vi.fn(async () => ({ id: "slot", updatedAt: new Date() })),
}));

vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: async () => async () => {} }));
vi.mock("@/lib/db", () => {
  const client = {
    server: { findUnique: mocks.serverFindUnique, update: mocks.serverUpdate },
    agentInstallSlot: { deleteMany: async () => ({ count: 0 }), upsert: mocks.slotUpsert },
    $queryRaw: async () => [],
  };
  return { prisma: { ...client, $transaction: (work: (tx: typeof client) => unknown) => work(client) } };
});
vi.mock("@/lib/ssh/client", () => ({ buildSshParamsFromServer: vi.fn(), execRemoteCommand: vi.fn() }));
vi.mock("../monitor", () => ({ MONITOR_SCRIPT: "echo metrics" }));
vi.mock("@/lib/config/env", () => ({
  config: { auth: { secret: "test-only-proof-key" }, app: { baseUrl: "https://hub.example.com" } },
}));

import {
  AGENT_WINDOWS_TASK_NAME,
  buildAgentPowerShell,
  buildWindowsAgentInstaller,
  prepareWindowsAgentInstall,
} from "../agent-service";
import { tokenHash } from "../agent/identity";
import { SCRIPT_AGENT_CREDENTIAL_FILE } from "../agent/powershell";
import { WINDOWS_HANDOVER_WAIT_SECONDS } from "../agent/windows-install";
import { WINDOWS_AGENT_VERSION } from "../agent-version";

const HUB = "https://hub.example.com";

/** A staged install command and the credential it carries. */
async function stagedCommand() {
  mocks.serverFindUnique.mockResolvedValueOnce({ id: "win", operatingSystem: "WINDOWS", managementMode: "AGENT", enabled: true, teamId: null });
  const { installCommand } = await prepareWindowsAgentInstall("win");
  const token = installCommand.match(/'(vca_win_install-[A-Za-z0-9_-]{43})'$/)?.[1];
  expect(token).toBeTruthy();
  return { installCommand, token: token! };
}

describe("Windows agent script generation", () => {
  it("embeds the poll endpoint and UTF-8 command shell, and reads the token from its own file", () => {
    const script = buildAgentPowerShell(HUB);
    expect(script).toContain(`$ENDPOINT = ${JSON.stringify("https://hub.example.com/api/agent/v1/poll")}`);
    expect(script).toContain(`$credentialPath = Join-Path $PSScriptRoot '${SCRIPT_AGENT_CREDENTIAL_FILE}'`);
    expect(script.indexOf("ReadAllText($credentialPath)")).toBeLessThan(script.indexOf("function Invoke-AgentPost"));
    expect(script).not.toMatch(/vca_[A-Za-z0-9-]+_[A-Za-z0-9_-]{32,}/);
    // Commands run through cmd with a UTF-8 codepage so output round-trips.
    expect(script).toContain("chcp 65001");
    expect(script).toContain("StandardOutputEncoding");
    // Long jobs are killed tree-wide (cmd children included) on timeout.
    expect(script).toContain("taskkill /PID ");
    // Hub protocol caps exitCode at 255; Windows exit codes are 32-bit.
    expect(script).toContain("$exitCode -gt 255");
    // Declared capabilities match what the agents actually implement.
    expect(script).toContain("@('metrics', 'command')");
    expect(script).not.toMatch(/capabilities = @\([^)]*'file'/);
  });

  it("reaches the hub from Server 2016 and stops both a rejected job and its polling loop", () => {
    const script = buildAgentPowerShell(HUB);
    // .NET before 4.7 offers no TLS 1.2 by default; SystemDefault (0) stays.
    expect(script.indexOf("-bor 3072")).toBeGreaterThanOrEqual(0);
    expect(script.indexOf("-bor 3072")).toBeLessThan(script.indexOf("New-Object System.Net.Http.HttpClient"));
    expect(script).toContain("if ($tlsProtocols -ne 0)");
    expect(script).toContain("'VControlHub-Agent/' + $VERSION + ' (windows)'");
    expect(script).toContain("if ($script:LastStatus -eq 401) { $cancelled = $true; break }");
    expect(script.indexOf("taskkill /PID ")).toBeLessThan(script.indexOf("throw 'Agent authorization revoked'"));
    expect(script).toContain("if ($script:LastStatus -eq 401) { break }");
    // A result the hub refuses is replaced once instead of resent forever.
    expect(script).toContain("$script:LastStatus -eq 400 -and $null -ne $pending");
    // Output is cut by its encoded size, not its length.
    expect(script).toContain("stdout = (Limit-Text $stdout $OUTPUT_LIMIT)");
  });

  it("reports host facts in the shared ===SYS=== section", () => {
    const script = buildAgentPowerShell(HUB);
    expect(script.indexOf("$lines.Add('===SYS===')")).toBeGreaterThan(script.indexOf("$lines.Add('===NET===')"));
    for (const key of ["arch=", "kernel=", "os=", "cpu=", "virt=", "procs=", "tcp=", "udp="]) {
      expect(script).toContain(`'${key}'`);
    }
  });

  it("emits metrics in the shared ===SECTION=== format the hub parser expects", () => {
    const script = buildAgentPowerShell(HUB);
    for (const marker of ["===CPU===", "===MEM===", "===SWAP===", "===DISK===", "===LOAD===", "===NET==="]) {
      expect(script).toContain(marker);
    }
    // Disk mount point must be the LAST field (df --output row shape).
    expect(script).toContain("'{0}G {1}G {2} {3}' -f $total, $used, $pct, $_.DeviceID");
    // CPU usage is encoded as idle/total = (100-usage)/100.
    expect(script).toContain("' 100'");
  });

  it("installs into %ProgramData% and registers a resilient SYSTEM scheduled task", () => {
    const installer = buildWindowsAgentInstaller(HUB);
    expect(installer).toContain("Administrator");
    expect(installer).toContain("$agentDir = Join-Path $env:ProgramData 'VControlHub'");
    expect(installer).toContain(`$taskName = ${JSON.stringify(AGENT_WINDOWS_TASK_NAME)}`);
    expect(installer).toContain("Register-ScheduledTask");
    expect(installer).toContain("-User 'SYSTEM' -RunLevel Highest");
    expect(installer).toContain("-RestartCount 999");
    expect(installer).toContain("Start-ScheduledTask");
    // A running Agent ignores Start-ScheduledTask and keeps its revoked token:
    // reinstalling stops it before writing and registering the new one.
    const stop = installer.indexOf("Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue");
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(stop).toBeLessThan(installer.indexOf("WriteAllBytes"));
    expect(stop).toBeLessThan(installer.indexOf("Register-ScheduledTask"));
    // Zero means no limit; 365 days stopped the Agent after a year of uptime.
    expect(installer).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero)");
    expect(installer).not.toContain("-Days 365");
    // The agent payload is embedded as base64, not inline script text.
    const agentScript = buildAgentPowerShell(HUB);
    expect(installer).not.toContain(agentScript);
    const base64 = installer.match(/FromBase64String\("([^"]+)"\)/)?.[1];
    expect(base64).toBeTruthy();
    expect(Buffer.from(base64!, "base64").toString("utf8")).toBe(agentScript);
  });

  it("stops the running Agent only after the hub handed its credential over, and leaves it running otherwise", () => {
    const installer = buildWindowsAgentInstaller(HUB);
    const wait = installer.indexOf("$handoverDeadline = [DateTime]::UtcNow.AddSeconds($handoverSeconds)");
    expect(wait).toBeGreaterThanOrEqual(0);
    expect(wait).toBeLessThan(installer.indexOf("Stop-ScheduledTask"));
    expect(installer).toContain(`$hubPoll = ${JSON.stringify(`${HUB}/api/agent/v1/poll`)}`);
    expect(installer).toContain("$hubHeaders = @{ Authorization = ('Bearer ' + $Token) }");
    expect(installer).toContain(`-Body '${JSON.stringify({ version: WINDOWS_AGENT_VERSION, stopping: true, installDrain: true })}'`);
    expect(installer).toContain("$reply.drained -is [bool] -and $reply.drained");
    expect(installer.indexOf("if (-not $drained)")).toBeLessThan(installer.indexOf("Stop-ScheduledTask"));
    expect(installer).toContain(`$handoverSeconds = ${WINDOWS_HANDOVER_WAIT_SECONDS}`);
    expect(installer).toContain("throw 'The running VControlHub agent is still finishing a job and was left running.");
    expect(installer).toContain("if ($status -eq 401) { throw 'This install command expired or a newer one replaced it.");
  });

  it("checks the installation identity before stopping the scheduled task", () => {
    const command = windowsAgentSelfRemoval(AGENT_WINDOWS_TASK_NAME, "original");
    expect(command).toContain("Start-Process");
    const script = Buffer.from(command.match(/'-EncodedCommand','([A-Za-z0-9+/=]+)'/)![1]!, "base64").toString("utf16le");
    expect(script).toContain("Global\\VControlHubAgentLifecycle");
    expect(script).toContain("VControlHubAgent");
    expect(script.indexOf("Start-Sleep")).toBeLessThan(script.indexOf("WaitOne"));
    expect(script.indexOf("WaitOne")).toBeLessThan(script.indexOf("-ne 'original'"));
    expect(script.indexOf("-ne 'original'")).toBeLessThan(script.indexOf("Stop-ScheduledTask"));
    expect(script.indexOf("Unregister-ScheduledTask")).toBeLessThan(script.indexOf("Remove-Item"));
  });

  it("starts an independent cleanup task and checks the unified credential before stopping either generation", () => {
    const identity = "a".repeat(64);
    const command = windowsAgentSelfRemoval(AGENT_WINDOWS_TASK_NAME, identity, true);
    expect(command.length + 64).toBeLessThan(8191);
    const helper = command.match(/VCH-Cleanup-[a-f0-9-]+/)![0];
    expect(command).toContain("Start-ScheduledTask");
    const script = Buffer.from(command.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)![1]!, "base64").toString("utf16le");
    expect(script).toContain(`Unregister-ScheduledTask -TaskName '${helper}'`);
    expect(script).toContain(".control.token");
    expect(script.indexOf(identity)).toBeGreaterThan(script.indexOf("SHA256"));
    expect(script.indexOf(identity)).toBeLessThan(script.indexOf("Stop-ScheduledTask"));
    for (const name of [AGENT_WINDOWS_TASK_NAME, "VControlHub-Agent", "VControlHub-Agent-Update", "vch-agent", "vch-agent-update", "vch-agent-recover"]) {
      expect(script).toContain(`'${name}'`);
    }
    expect(script).not.toContain("vch-files");
    // The updater's rollback copy goes with the binaries: an uninstall leaves no Agent executable behind.
    for (const binary of ["vch-agent.exe", "vch-agent.exe.prev", "vch-agent-update.exe"]) {
      expect(script).toContain(`\"$native\\${binary}\"`);
    }
  });

  it("verifies the directory and the protected DACL of a fresh script and credential file before writing either", () => {
    const script = buildWindowsAgentInstaller(HUB);
    const guardDirectory = script.indexOf("Protect-AgentPath $agentDir $true");
    const files = script.indexOf("foreach ($path in @($agentPath, $credentialPath))");
    const createFile = script.indexOf("[IO.FileMode]::CreateNew");
    const guardFile = script.indexOf("Protect-AgentPath $path $false");
    expect(script).toContain("icacls.exe $Path /inheritance:r /grant:r");
    expect(script).toContain("if ($LASTEXITCODE -ne 0)");
    expect(script).toContain("@('S-1-5-18', 'S-1-5-32-544')");
    expect(script).toContain("!$acl.AreAccessRulesProtected");
    expect(guardDirectory).toBeGreaterThanOrEqual(0);
    expect(files).toBeGreaterThan(guardDirectory);
    expect(createFile).toBeGreaterThan(files);
    expect(guardFile).toBeGreaterThan(createFile);
    expect(script).toContain(`$credentialPath = Join-Path $agentDir '${SCRIPT_AGENT_CREDENTIAL_FILE}'`);
    expect(script.indexOf("::WriteAllBytes($agentPath")).toBeGreaterThan(guardFile);
    expect(script.indexOf("::WriteAllText($credentialPath, $Token)")).toBeGreaterThan(guardFile);
  });

  it("serves an installer and an agent.ps1 that hold no credential and receive it from the command", async () => {
    const { installCommand, token } = await stagedCommand();
    // The bootstrap serves this text to the command's credential; Windows PowerShell may log all of it.
    const installer = buildWindowsAgentInstaller(HUB);
    const agent = Buffer.from(installer.match(/FromBase64String\("([^"]+)"\)/)![1]!, "base64").toString("utf8");
    for (const text of [installer, agent]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(token.slice("vca_win_".length));
      expect(text).not.toContain(tokenHash(token));
    }
    expect(installer.startsWith("# VControlHub Windows agent installer")).toBe(true);
    expect(installer).toMatch(/^param\(\[string\]\$Token\)$/m);
    expect(installer.indexOf("if ($Token -cnotmatch '^vca_[^_]+_install-[A-Za-z0-9_-]+$')")).toBeLessThan(installer.indexOf("$mutex ="));
    // The command passes the credential as the installer's argument, the same way as the native command.
    expect(installCommand.endsWith(`))) '${token}'`)).toBe(true);
    expect(installCommand).toContain(`-Headers @{ Authorization = 'Bearer ${token}' }`);
    // The scheduled task starts agent.ps1 by path, without the credential.
    expect(installer).toContain("-Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $agentPath + '\"')");
  });

  it("takes the pasted line out of the PowerShell history only once the Agent was started", () => {
    const installer = buildWindowsAgentInstaller(HUB);
    const forget = installer.indexOf("$historyPath = (Get-PSReadLineOption).HistorySavePath");
    expect(forget).toBeGreaterThan(installer.indexOf("Start-ScheduledTask -TaskName $taskName"));
    expect(installer).toContain("Where-Object { -not $_.Contains($Token) }");
  });
});

describe("prepareWindowsAgentInstall", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.serverUpdate.mockResolvedValue({ id: "win" });
  });

  it("returns a one-liner that fetches the bootstrap script with a staged candidate token and passes the token to it", async () => {
    mocks.serverFindUnique
      .mockResolvedValueOnce({ id: "win", operatingSystem: "WINDOWS", managementMode: "AGENT", enabled: true, teamId: null });
    const plan = await prepareWindowsAgentInstall("win");
    expect(plan.installCommand).toContain("https://hub.example.com/api/agent/v1/bootstrap");
    expect(plan.installCommand).toMatch(/Bearer vca_win_install-/);
    expect(plan.installCommand).toMatch(/\)\)\) 'vca_win_install-[A-Za-z0-9_-]{43}'$/);
    // TLS 1.2 is enabled before the download (Windows Server 2016).
    expect(plan.installCommand.indexOf("-bor 3072")).toBeLessThan(plan.installCommand.indexOf("Invoke-RestMethod"));
    // The running Agent keeps its credential until the candidate connects; the slot holds only a proof.
    expect(mocks.serverUpdate).not.toHaveBeenCalled();
    const staged = (mocks.slotUpsert.mock.calls[0] as unknown as [{ create: { purpose: string; payload: { proof: string } } }])[0].create;
    expect(staged.purpose).toBe("windows");
    expect(staged.payload.proof).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.installCommand).not.toContain(staged.payload.proof);
  });

  it("rejects Linux nodes and non-Agent mode before issuing a token", async () => {
    mocks.serverFindUnique.mockResolvedValueOnce({ operatingSystem: "LINUX", managementMode: "AGENT" });
    await expect(prepareWindowsAgentInstall("srv1")).rejects.toThrow(/Windows/);
    mocks.serverFindUnique.mockResolvedValueOnce({ operatingSystem: "WINDOWS", managementMode: "DIRECT" });
    await expect(prepareWindowsAgentInstall("win")).rejects.toThrow(/Agent/i);
    expect(mocks.serverUpdate).not.toHaveBeenCalled();
    expect(mocks.slotUpsert).not.toHaveBeenCalled();
  });
});
