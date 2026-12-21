/** @vitest-environment node */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildFileAgentCommands } from "@/lib/storage/file-agent-setup";

const mocks = vi.hoisted(() => ({ serverFindUnique: vi.fn(), serverUpdate: vi.fn(), slotUpsert: vi.fn(async () => ({ id: "slot", updatedAt: new Date() })) }));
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
vi.mock("@/lib/config/env", () => ({
  config: { auth: { secret: "test-only-proof-key" }, app: { baseUrl: "https://hub.example.com" } },
}));

import { buildAgentPowerShell, buildWindowsAgentInstaller, prepareWindowsAgentInstall } from "../agent-service";
import { removeWindowsAgent, windowsAgentSelfRemoval } from "../agent-lifecycle-scripts";
import { SCRIPT_AGENT_CREDENTIAL_FILE } from "../agent/powershell";
import { WINDOWS_HANDOVER_WAIT_SECONDS } from "../agent/windows-install";
import { WINDOWS_AGENT_VERSION } from "../agent-version";
import { parseMonitorScriptOutput } from "../monitor";

const HUB = "https://hub.example.com";
const TOKEN = "vca_win_install-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
const dir = process.platform === "win32" ? mkdtempSync(join(tmpdir(), "vch-agent-")) : "";
// The scripts below run next to the credential file agent.ps1 reads when it starts.
if (dir) writeFileSync(join(dir, SCRIPT_AGENT_CREDENTIAL_FILE), TOKEN, "utf8");

function powershell(args: string[]) {
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], { encoding: "utf8", timeout: 60_000 });
}

/** PowerShell's own parser: any syntax error in what the hub generates. */
function parseErrors(name: string, script: string) {
  const file = join(dir, `${name}.ps1`);
  writeFileSync(file, script, "utf8");
  const check = `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$errors); $errors | ForEach-Object { $_.Message }`;
  const result = powershell(["-Command", check]);
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  return `${result.stdout}${result.stderr}`.trim();
}

// Only Windows has Windows PowerShell; CI's test-windows job runs these.
describe.skipIf(process.platform !== "win32")("Windows Agent scripts in Windows PowerShell", () => {
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("generates an agent, installer and install command that parse", async () => {
    mocks.serverFindUnique
      .mockResolvedValueOnce({ id: "win", operatingSystem: "WINDOWS", managementMode: "AGENT", enabled: true, teamId: null });
    mocks.serverUpdate.mockResolvedValue({ id: "win" });
    const { installCommand } = await prepareWindowsAgentInstall("win");
    expect(parseErrors("agent", buildAgentPowerShell(HUB))).toBe("");
    expect(parseErrors("installer", buildWindowsAgentInstaller(HUB))).toBe("");
    expect(parseErrors("install-command", installCommand)).toBe("");
    const nativeRemoval = windowsAgentSelfRemoval("VControlHubAgent", "a".repeat(64), true);
    const child = nativeRemoval.match(/-EncodedCommand ([A-Za-z0-9+/=]+)/)![1]!;
    expect(parseErrors("remove-agent", Buffer.from(child, "base64").toString("utf16le"))).toBe("");
    expect(parseErrors("install-files", buildFileAgentCommands({
      hub: HUB, token: "vcf_fixture", root: "D:\\Shared Files", writable: false, platform: "windows",
    }))).toBe("");
    expect(parseErrors("install-second-share", buildFileAgentCommands({
      hub: HUB, token: "vcf_fixture", root: "E:\\Archive", writable: true, platform: "windows", nodeId: "node-two",
    }))).toBe("");
  });

  it("requires elevation to remove old explicit grants and verify both installation ACLs", () => {
    const installer = buildWindowsAgentInstaller(HUB);
    const protect = installer.slice(installer.indexOf("function Protect-AgentPath"), installer.indexOf("Protect-AgentPath $agentDir $true"));
    const file = join(dir, "permissions.ps1");
    const token = powershell(["-Command", "([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"]);
    expect(token.status, token.stderr).toBe(0);
    expect(token.stdout.trim()).toMatch(/^(True|False)$/);
    if (token.stdout.trim() === "False") {
      expect(parseErrors("protect-agent-path", protect)).toBe("");
      // Run just the generated installer's prerequisite, before any host or task mutation.
      writeFileSync(file, installer.slice(installer.indexOf("$ErrorActionPreference"), installer.indexOf("if ($Token -cnotmatch")), "utf8");
      const refused = powershell(["-File", file]);
      expect(refused.status).toBe(1);
      expect(refused.stderr.replace(/\s+/g, " ")).toContain("requires an elevated (Administrator) PowerShell");
      return;
    }
    writeFileSync(file, [
      "$ErrorActionPreference = 'Stop'",
      protect,
      "$agentDir = Join-Path $PSScriptRoot 'acl-fixture'",
      "New-Item -Type Directory -Path $agentDir | Out-Null",
      "& icacls.exe $agentDir /grant '*S-1-5-32-545:(OI)(CI)R' | Out-Null",
      "if ($LASTEXITCODE -ne 0) { throw 'fixture ACL failed' }",
      "Protect-AgentPath $agentDir $true",
      "$agentPath = Join-Path $agentDir 'agent.ps1'",
      "[IO.File]::Open($agentPath, [IO.FileMode]::CreateNew).Dispose()",
      "Protect-AgentPath $agentPath $false",
      "foreach ($path in @($agentDir, $agentPath)) {",
      "  $acl = if ($path -eq $agentDir) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }",
      "  $sids = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object",
      "  if (!$acl.AreAccessRulesProtected -or ($sids -join ',') -ne 'S-1-5-18,S-1-5-32-544') { throw 'Unexpected permissions' }",
      "}",
    ].join("\n"), "utf8");
    const result = powershell(["-File", file]);
    expect(result.status, result.stderr).toBe(0);
  });

  function runHeartbeatJob(status: 401 | 403, lines: string[]) {
    const script = buildAgentPowerShell(HUB);
    const file = join(dir, `heartbeat-${status}.ps1`);
    writeFileSync(file, [
      script.slice(0, script.search(/^while \(\$true\) \{/m)),
      "$HEARTBEAT_SECONDS = 0",
      "$script:lastMetrics = [DateTime]::UtcNow",
      `function Invoke-AgentPost { $script:LastStatus = ${status}; throw 'denied' }`,
      ...lines,
    ].join("\n"), "utf8");
    return powershell(["-File", file]);
  }

  it("stops a long job on an HTTP 401 heartbeat", () => {
    const result = runHeartbeatJob(401, [
      "$watch = [Diagnostics.Stopwatch]::StartNew()",
      "try { Invoke-AgentJob ([pscustomobject]@{ id = 'running'; command = 'ping -n 30 127.0.0.1'; timeoutMs = 60000 }); exit 1 }",
      "catch { if ($_.Exception.Message -ne 'Agent authorization revoked' -or $watch.Elapsed.TotalSeconds -gt 15) { exit 1 } }",
    ]);
    expect(result.status, result.stderr).toBe(0);
  }, 30_000);

  it("lets the job finish after an HTTP 403 heartbeat", () => {
    const result = runHeartbeatJob(403, [
      "$result = Invoke-AgentJob ([pscustomobject]@{ id = 'finishing'; command = 'ping -n 3 127.0.0.1 >nul && echo finished'; timeoutMs = 15000 })",
      "if ($script:LastStatus -ne 403) { throw 'No forbidden heartbeat was sent' }",
      "$result | ConvertTo-Json -Compress",
    ]);
    expect(result.status, result.stderr).toBe(0);
    const receipt = JSON.parse(result.stdout.trim());
    expect(receipt).toMatchObject({ jobId: "finishing", exitCode: 0, stderr: "" });
    expect(receipt.stdout.trim()).toBe("finished");
  }, 30_000);

  // Three cold PowerShell launches each compile the agent's output reader.
  it("restores the terminal receipt in a fresh PowerShell process", () => {
    const script = buildAgentPowerShell(HUB);
    const main = script.search(/^while \(\$true\) \{/m);
    expect(main).toBeGreaterThan(0);
    const file = join(dir, "receipt.ps1");
    const run = (lines: string[]) => {
      writeFileSync(file, [script.slice(0, main), ...lines].join("\n"), "utf8");
      const result = powershell(["-File", file]);
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    run(["Save-Receipt @{ jobId = 'fixture'; stdout = 'done'; stderr = ''; exitCode = 0 }"]);
    expect(JSON.parse(run(["$pending | ConvertTo-Json -Compress", "[IO.File]::Delete($receiptPath)"])))
      .toMatchObject({ jobId: "fixture", stdout: "done", exitCode: 0 });
    expect(run(["if ($pending) { exit 1 }"])).toBe("");
  }, 60_000);

  /** Runs the installer's handover wait against a hub that drains for `draining` rounds and answers `activation` to the build heartbeat. */
  function runHandover(draining: number, activation: number, seconds: number, waitingReply = "@{ drained = $false }") {
    const installer = buildWindowsAgentInstaller(HUB);
    const wait = installer.slice(installer.indexOf("# Wait until the hub hands this credential over"), installer.indexOf("# An installed Agent keeps its old token"));
    const file = join(dir, `handover-${draining}-${activation}.ps1`);
    writeFileSync(file, [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -TypeDefinition 'public class FakeHubResponse { public int StatusCode; } public class FakeHubError : System.Exception { public FakeHubResponse Response; public FakeHubError(int code) : base(\"hub returned \" + code) { Response = new FakeHubResponse(); Response.StatusCode = code; } }'",
      "$script:rounds = 0",
      "$script:requests = New-Object System.Collections.Generic.List[string]",
      "function Start-Sleep { }",
      // The installer's argument, as the install command passes it.
      `$Token = '${TOKEN}'`,
      "function Invoke-RestMethod {",
      "  param([switch]$UseBasicParsing, [string]$Method, [string]$Uri, [hashtable]$Headers, [string]$ContentType, [int]$TimeoutSec, [string]$Body)",
      "  $script:requests.Add($Method + ' ' + $Uri + ' ' + $Headers.Authorization + ' ' + $Body)",
      "  $script:rounds++",
      `  if (${activation} -ne 200) { throw [FakeHubError]::new(${activation}) }`,
      `  if ($script:rounds -le ${draining}) { return ${waitingReply} }`,
      "  return @{ drained = $true }",
      "}",
      wait.replace(`$handoverSeconds = ${WINDOWS_HANDOVER_WAIT_SECONDS}`, `$handoverSeconds = ${seconds}`),
      "Write-Output ('stopping the old Agent after ' + $script:rounds + ' rounds')",
      "$script:requests | ForEach-Object { Write-Output $_ }",
    ].join("\n"), "utf8");
    return powershell(["-File", file]);
  }

  it.each(["@{ drained = $false }", "@{ job = $null }", "@{ drained = 'false' }"])("waits for explicit drain on replay despite HTTP 200 and %s", waitingReply => {
    const result = runHandover(2, 200, 60, waitingReply);
    expect(result.status, result.stderr).toBe(0);
    const [summary, ...requests] = result.stdout.trim().split(/\r?\n/);
    expect(summary).toBe("stopping the old Agent after 3 rounds");
    const heartbeat = `Post ${HUB}/api/agent/v1/poll Bearer ${TOKEN} {"version":"${WINDOWS_AGENT_VERSION}","stopping":true,"installDrain":true}`;
    expect(requests).toEqual([heartbeat, heartbeat, heartbeat]);
  }, 30_000);

  it("leaves the old Agent running while it still works on a job, and says why", () => {
    const result = runHandover(1_000, 200, 0);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("stopping the old Agent");
    expect(result.stderr.replace(/\s+/g, " ")).toContain("still finishing a job and was left running");
  }, 30_000);

  it("stops at once when the hub no longer accepts this install command", () => {
    const result = runHandover(0, 401, 60);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("stopping the old Agent");
    expect(result.stderr.replace(/\s+/g, " ")).toContain("expired or a newer one replaced it");
  }, 30_000);

  it("waits until a stopped Agent task ended before it unregisters it and removes the programs", () => {
    const file = join(dir, "removal.ps1");
    writeFileSync(file, [
      "$ErrorActionPreference = 'Stop'",
      "$env:ProgramData = Join-Path $PSScriptRoot 'removal-data'",
      "$env:ProgramFiles = Join-Path $PSScriptRoot 'removal-programs'",
      "New-Item -Type Directory -Force -Path (Join-Path $env:ProgramData 'VControlHub'), (Join-Path $env:ProgramFiles 'VControlHub\\agent.json.state') | Out-Null",
      `foreach ($name in @('agent.ps1', '${SCRIPT_AGENT_CREDENTIAL_FILE}', 'install-id')) { Set-Content -LiteralPath (Join-Path $env:ProgramData "VControlHub\\$name") -Value old }`,
      "foreach ($name in @('vch-agent.exe', 'agent.json')) { Set-Content -LiteralPath (Join-Path $env:ProgramFiles \"VControlHub\\$name\") -Value old }",
      "$script:events = New-Object System.Collections.Generic.List[string]",
      "$script:checks = 0",
      // The script Agent's task reports Running twice after the stop request, as a task does while its process exits.
      "function Get-ScheduledTask { [CmdletBinding()] param([string]$TaskName, [string]$TaskPath) if ($TaskName -ne 'VControlHubAgent') { return }; $script:checks++; [pscustomobject]@{ State = $(if ($script:checks -le 3) { 'Running' } else { 'Ready' }) } }",
      "function Stop-ScheduledTask { param([string]$TaskName, [string]$TaskPath) $script:events.Add('stop ' + $TaskName) }",
      "function Unregister-ScheduledTask { param([string]$TaskName, [string]$TaskPath, [switch]$Confirm) $script:events.Add('unregister ' + $TaskName + ' after ' + $script:checks + ' checks') }",
      "function Start-Sleep { }",
      ...removeWindowsAgent("VControlHubAgent"),
      "$script:events | ForEach-Object { Write-Output $_ }",
      "Write-Output ('left: ' + ((Get-ChildItem -Recurse -Name -LiteralPath $PSScriptRoot | Where-Object { $_ -like 'removal-*' }) -join ','))",
    ].join("\n"), "utf8");
    const result = powershell(["-File", file]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toEqual([
      "stop VControlHubAgent",
      "unregister VControlHubAgent after 4 checks",
      // Only SYSTEM can open the native Agent's state, so an installer leaves it.
      "left: removal-data,removal-programs,removal-programs\\VControlHub,removal-programs\\VControlHub\\agent.json.state",
    ]);
  }, 30_000);

  it("leaves a replacement installation and its task alone during deferred removal", () => {
    const command = windowsAgentSelfRemoval("VControlHubAgent", "previous");
    const script = Buffer.from(command.match(/'-EncodedCommand','([A-Za-z0-9+/=]+)'/)![1]!, "base64").toString("utf16le");
    const file = join(dir, "stale-cleanup.ps1");
    writeFileSync(file, [
      "$ErrorActionPreference = 'Stop'",
      "$env:ProgramData = $PSScriptRoot",
      "$env:ProgramFiles = $PSScriptRoot",
      "New-Item -Type Directory -Path (Join-Path $PSScriptRoot 'VControlHub') -Force | Out-Null",
      "$stamp = Join-Path $PSScriptRoot 'VControlHub/install-id'",
      "Set-Content -LiteralPath $stamp -Value 'replacement'",
      "function Stop-ScheduledTask { throw 'old cleanup reached the replacement task' }",
      "function Unregister-ScheduledTask { throw 'old cleanup reached the replacement task' }",
      "& {", script, "}",
      "if ((Get-Content -LiteralPath $stamp -Raw).Trim() -ne 'replacement') { exit 1 }",
    ].join("\n"), "utf8");
    const result = powershell(["-File", file]);
    expect(result.status, result.stderr).toBe(0);
  }, 30_000);

  it("collects metrics and host facts the hub parser reads", () => {
    const script = buildAgentPowerShell(HUB);
    // Everything before the poll loop: settings and functions, no network.
    const file = join(dir, "metrics.ps1");
    writeFileSync(file, `${script.slice(0, script.search(/^while \(\$true\) \{/m))}\nGet-AgentMetrics\n`, "utf8");
    const result = powershell(["-File", file]);
    expect(result.status, result.stderr).toBe(0);
    const metrics = parseMonitorScriptOutput(result.stdout);
    expect(metrics.cpu.cores).toBeGreaterThan(0);
    expect(metrics.memory.totalMb).toBeGreaterThan(0);
    expect(metrics.disk.length).toBeGreaterThan(0);
    expect(metrics.system?.os).toMatch(/Windows/);
    expect(metrics.system?.arch).toMatch(/^(x86_64|aarch64|i686)$/);
    expect(metrics.system?.processes).toBeGreaterThan(0);
  }, 60_000);

  it("reports a job when cmd ends, not when a process it left running does", () => {
    // The process holds the output pipes; reading to their end waited for it.
    const script = buildAgentPowerShell(HUB);
    const file = join(dir, "job.ps1");
    writeFileSync(file, [
      script.slice(0, script.search(/^while \(\$true\) \{/m)),
      "$watch = [Diagnostics.Stopwatch]::StartNew()",
      "$result = Invoke-AgentJob ([pscustomobject]@{ id = 'bg'; command = 'start /b ping -n 25 127.0.0.1 & echo started'; timeoutMs = 60000 })",
      "[pscustomobject]@{ seconds = $watch.Elapsed.TotalSeconds; exitCode = $result.exitCode } | ConvertTo-Json -Compress",
    ].join("\n"), "utf8");
    const result = powershell(["-File", file]);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!) as { seconds: number; exitCode: number };
    expect(report.exitCode).toBe(0);
    expect(report.seconds).toBeLessThan(20);
  }, 60_000);
});
