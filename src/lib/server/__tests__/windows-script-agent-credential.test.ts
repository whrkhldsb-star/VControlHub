/** @vitest-environment node */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: async () => async () => {} }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/ssh/client", () => ({ buildSshParamsFromServer: vi.fn(), execRemoteCommand: vi.fn() }));
vi.mock("@/lib/config/env", () => ({ config: { auth: { secret: "test-only-proof-key" }, app: { baseUrl: "https://hub.example.com" } } }));

import { PROTECT_WINDOWS_AGENT_PATH } from "@/lib/agent-install/service-templates";
import { buildAgentPowerShell, SCRIPT_AGENT_CREDENTIAL_FILE } from "../agent/powershell";
import { buildWindowsAgentInstaller } from "../agent/windows-install";

const HUB = "https://hub.example.com";
const TOKEN = "vca_win_install-abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
const dir = process.platform === "win32" ? mkdtempSync(join(tmpdir(), "vch-script-credential-")) : "";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function powershell(file: string) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { encoding: "utf8", timeout: 60_000 });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.replace(/\s+/g, " ") };
}

/** agent.ps1 up to its poll loop (settings and functions, no network), run from `folder`, followed by `lines`. */
function runAgentStart(folder: string, credential: string | null, lines: string[]) {
  const home = join(dir, folder);
  mkdirSync(home);
  if (credential !== null) writeFileSync(join(home, SCRIPT_AGENT_CREDENTIAL_FILE), credential, "utf8");
  const script = buildAgentPowerShell(HUB);
  const file = join(home, "agent.ps1");
  writeFileSync(file, [script.slice(0, script.search(/^while \(\$true\) \{/m)), ...lines].join("\n"), "utf8");
  return powershell(file);
}

/**
 * The installer's own part under its lock, run against a scratch %ProgramData% with every scheduled-task cmdlet, the
 * hub and Protect-AgentPath replaced by functions that only record what they were asked: nothing here touches a task,
 * a real Agent directory or an ACL of this host.
 */
function runInstall(name: string, hub: "drained" | "expired") {
  const installer = buildWindowsAgentInstaller(HUB);
  const start = installer.indexOf("$taskName = ");
  const end = installer.indexOf("\n} finally {");
  expect(start).toBeGreaterThan(installer.indexOf("$mutex = "));
  expect(end).toBeGreaterThan(start);
  const home = join(dir, name);
  mkdirSync(home);
  const history = join(home, "ConsoleHost_history.txt");
  writeFileSync(history, ["Get-Service", `& ([scriptblock]::Create((irm ${HUB}/api/agent/v1/bootstrap))) '${TOKEN}'`, "hostname", ""].join("\r\n"), "utf8");
  const part = installer.slice(start, end)
    .replace(PROTECT_WINDOWS_AGENT_PATH, [
      "function Protect-AgentPath($Path, [bool]$Directory) {",
      "  $script:events.Add('protect ' + (Split-Path -Leaf $Path) + ' ' + $(if ($Directory) { 'directory' } else { [string](Get-Item -LiteralPath $Path).Length + ' bytes' }))",
      "}",
    ].join("\n"))
    .replace("(Get-PSReadLineOption).HistorySavePath", `'${history}'`);
  const file = join(home, "install.ps1");
  writeFileSync(file, [
    "$ErrorActionPreference = 'Stop'",
    `$Token = '${TOKEN}'`,
    "$env:ProgramData = Join-Path $PSScriptRoot 'data'",
    "$script:events = New-Object System.Collections.Generic.List[string]",
    "Add-Type -TypeDefinition 'public class FakeHubResponse { public int StatusCode; } public class FakeHubError : System.Exception { public FakeHubResponse Response; public FakeHubError(int code) : base(\"hub returned \" + code) { Response = new FakeHubResponse(); Response.StatusCode = code; } }'",
    "function Invoke-RestMethod {",
    "  param([switch]$UseBasicParsing, [string]$Method, [string]$Uri, [hashtable]$Headers, [string]$ContentType, [int]$TimeoutSec, [string]$Body)",
    "  $script:events.Add('hub ' + $Headers.Authorization)",
    hub === "drained" ? "  return @{ drained = $true }" : "  throw [FakeHubError]::new(401)",
    "}",
    "function Start-Sleep { }",
    "function Get-ScheduledTask { }",
    "function Stop-ScheduledTask { param([string]$TaskName) $script:events.Add('stop ' + $TaskName) }",
    "function New-ScheduledTaskAction { param([string]$Execute, [string]$Argument) $Execute + ' ' + $Argument }",
    "function New-ScheduledTaskTrigger { 'at startup' }",
    "function New-ScheduledTaskSettingsSet { 'settings' }",
    "function Register-ScheduledTask { param([string]$TaskName, $Action, $Trigger, $Settings, [string]$User, [string]$RunLevel, [switch]$Force) $script:events.Add('register ' + $TaskName + ' as ' + $User + ': ' + $Action) }",
    "function Start-ScheduledTask { param([string]$TaskName) $script:events.Add('start ' + $TaskName) }",
    "try {",
    part,
    "} finally {",
    "  $script:events | ForEach-Object { Write-Output $_ }",
    "}",
  ].join("\n"), "utf8");
  const result = powershell(file);
  const agentDir = join(home, "data", "VControlHub");
  const read = (leaf: string) => { try { return readFileSync(join(agentDir, leaf), "utf8"); } catch { return null; } };
  return { ...result, history: readFileSync(history, "utf8").split(/\r?\n/).filter(Boolean), read };
}

// Only Windows has Windows PowerShell; CI's test-windows job runs these.
describe.skipIf(process.platform !== "win32")("the Windows script Agent's credential in Windows PowerShell", () => {
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("starts agent.ps1 with the credential in the file next to it", () => {
    const result = runAgentStart("reads", TOKEN, ["Write-Output $receiptPath"]);
    expect(result.status, result.stderr).toBe(0);
    // The receipt store is named after the credential the Agent polls with.
    expect(result.stdout.endsWith(`\\reads\\receipt-${sha256(TOKEN).toUpperCase()}.json`), result.stdout).toBe(true);
  }, 60_000);

  it.each([
    ["missing", null],
    ["empty", ""],
    ["damaged", "w5f-not-a-credential-0123456789abcdefghijklmnop"],
  ])("refuses to start with a %s credential file and never repeats what the file holds", (folder, credential) => {
    const result = runAgentStart(folder, credential, ["Write-Output 'polling'"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("The VControlHub agent credential ");
    expect(result.stderr).toContain(`\\${folder}\\${SCRIPT_AGENT_CREDENTIAL_FILE} is missing or damaged. Run the install command from the server page again.`);
    if (credential) expect(result.stderr).not.toContain(credential);
  }, 60_000);

  it("refuses to install without the credential the install command passes", () => {
    const installer = buildWindowsAgentInstaller(HUB);
    const check = installer.slice(installer.indexOf("if ($Token -cnotmatch"), installer.indexOf("$mutex = "));
    for (const [name, token] of [["none", null], ["native", TOKEN.replace("_install-", "_unified-")], ["cut", "vca_win_"], ["given", TOKEN]] as const) {
      const file = join(dir, `check-${name}.ps1`);
      writeFileSync(file, ["$ErrorActionPreference = 'Stop'", ...(token === null ? [] : [`$Token = '${token}'`]), check, "Write-Output 'accepted'"].join("\n"), "utf8");
      const result = powershell(file);
      if (token === TOKEN) {
        expect(result, name).toMatchObject({ status: 0, stdout: "accepted" });
      } else {
        expect(result.status, name).toBe(1);
        expect(result.stderr, name).toContain("Run the install command exactly as the server page shows it: it passes this installer its credential.");
      }
    }
  }, 60_000);

  it("writes the credential only into a file it restricted while empty, stamps its hash and leaves it out of the task", () => {
    const result = runInstall("installed", "drained");
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.split(/\r?\n/);
    expect(lines).toEqual([
      "VControlHub agent installed and started.",
      `hub Bearer ${TOKEN}`,
      "stop VControlHubAgent",
      "protect VControlHub directory",
      "protect agent.ps1 0 bytes",
      `protect ${SCRIPT_AGENT_CREDENTIAL_FILE} 0 bytes`,
      expect.stringMatching(/^register VControlHubAgent as SYSTEM: powershell\.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ".+\\installed\\data\\VControlHub\\agent\.ps1"$/),
      "start VControlHubAgent",
    ]);
    expect(result.read(SCRIPT_AGENT_CREDENTIAL_FILE)).toBe(TOKEN);
    expect(result.read("install-id")).toBe(sha256(TOKEN));
    expect(result.read("agent.ps1")).toBe(buildAgentPowerShell(HUB));
    expect(result.read("agent.ps1")).not.toContain(TOKEN);
    // Once the Agent runs with it, the pasted line, credential included, leaves the history file.
    expect(result.history).toEqual(["Get-Service", "hostname"]);
  }, 60_000);

  it("keeps the pasted line and changes nothing when the hub refuses the command", () => {
    const result = runInstall("refused", "expired");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("This install command expired or a newer one replaced it.");
    expect(result.stdout).toBe(`hub Bearer ${TOKEN}`);
    expect(result.read(SCRIPT_AGENT_CREDENTIAL_FILE)).toBeNull();
    expect(result.history).toHaveLength(3);
    expect(result.history[1]).toContain(TOKEN);
  }, 60_000);
});
