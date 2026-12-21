import type { Prisma } from "@prisma/client";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { powershellLiteral, withWindowsAgentInstallLock } from "../agent-lifecycle-scripts";
import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";
import { AGENT_WINDOWS_TASK_NAME } from "./constants";
import { POWERSHELL_ENABLE_TLS12 } from "./host-scripts";
import { PROTECT_WINDOWS_AGENT_PATH } from "@/lib/agent-install/service-templates";
import { WINDOWS_AGENT_VERSION } from "../agent-version";
import { stageWindowsAgentToken } from "./identity";
import { buildAgentPowerShell, SCRIPT_AGENT_CREDENTIAL_FILE } from "./powershell";

/** How long the installer waits for the running Agent to report its claimed work before it leaves it running. */
export const WINDOWS_HANDOVER_WAIT_SECONDS = 120;

/**
 * While the install is staged the running Agent receives no new work, and the hub switches to the installer's
 * credential on a heartbeat that carries the new build, once that Agent has reported every job it claimed. The
 * installer polls without claiming work until the hub explicitly confirms the drain. The same check applies
 * when an operator reruns an install command whose credential is already active. `version` is the build the
 * installer puts in place, and `authorization` the PowerShell expression of its Authorization header.
 */
export function awaitAgentHandover(hubUrl: string, version: string, authorization: string) {
  const body = JSON.stringify({ version, stopping: true, installDrain: true });
  return [
    "# Wait until the hub hands this credential over, after the running Agent reported its claimed work.",
    `$hubPoll = ${JSON.stringify(new URL("/api/agent/v1/poll", hubUrl).toString())}`,
    `$hubHeaders = @{ Authorization = ${authorization} }`,
    `$handoverSeconds = ${WINDOWS_HANDOVER_WAIT_SECONDS}`,
    "$handoverDeadline = [DateTime]::UtcNow.AddSeconds($handoverSeconds)",
    "$drained = $false",
    "while ([DateTime]::UtcNow -lt $handoverDeadline) {",
    "  $remaining = [Math]::Ceiling(($handoverDeadline - [DateTime]::UtcNow).TotalSeconds)",
    "  $timeout = [Math]::Max(1, [Math]::Min(30, [int]$remaining))",
    "  try {",
    `    $reply = Invoke-RestMethod -UseBasicParsing -Method Post -Uri $hubPoll -Headers $hubHeaders -ContentType 'application/json' -TimeoutSec $timeout -Body '${body}'`,
    "    if ($reply.drained -is [bool] -and $reply.drained -and [DateTime]::UtcNow -lt $handoverDeadline) { $drained = $true; break }",
    "  } catch {",
    "    $failure = $_",
    "    $status = 0",
    "    try { $status = [int]$failure.Exception.Response.StatusCode } catch { }",
    "    if ($status -eq 401) { throw 'This install command expired or a newer one replaced it. Generate a new install command.' }",
    "  }",
    "  $remaining = [Math]::Floor(($handoverDeadline - [DateTime]::UtcNow).TotalMilliseconds)",
    "  if ($remaining -gt 0) { Start-Sleep -Milliseconds ([Math]::Min(5000, [int]$remaining)) }",
    "}",
    "if (-not $drained) {",
    "  throw 'The running VControlHub agent is still finishing a job and was left running. Run the install command again once it is done.'",
    "}",
  ];
}

/**
 * The one-line command an operator pastes. The credential travels to the installer as its argument, so the installer
 * text the hub serves never contains it: Windows PowerShell writes the text of scripts it considers suspicious to an
 * event log that every interactive user can read, and other hosts log all script text.
 */
export function windowsInstallCommand(bootstrapUrl: string, token: string) {
  const download = `Invoke-RestMethod -UseBasicParsing -Uri ${powershellLiteral(bootstrapUrl)} -Headers @{ Authorization = ${powershellLiteral(`Bearer ${token}`)} }`;
  return `${POWERSHELL_ENABLE_TLS12}; & ([scriptblock]::Create((${download}))) ${powershellLiteral(token)}`;
}

/**
 * PSReadLine saved the pasted line, credential included, to the user's history file before the installer ran. Once
 * the Agent runs with that credential the line is no longer needed: it goes from the file. After a failure the line
 * stays, so the operator can run it again. Reads the installer's `$Token`.
 */
export function forgetInstallLine() {
  return [
    "try {",
    "  $historyPath = (Get-PSReadLineOption).HistorySavePath",
    "  if ($historyPath -and (Test-Path -LiteralPath $historyPath)) {",
    "    $history = [IO.File]::ReadAllLines($historyPath)",
    "    $kept = [string[]]@($history | Where-Object { -not $_.Contains($Token) })",
    "    if ($kept.Count -ne $history.Count) { [IO.File]::WriteAllLines($historyPath, $kept) }",
    "  }",
    "} catch { }",
  ];
}

// compat(remove by 2027-06-30): legacy script agent sunset
/**
 * Installer script served by GET /api/agent/v1/bootstrap for the credential of a script install. The install command
 * runs it in an elevated PowerShell on the Windows machine and passes the credential as its argument; neither this
 * text nor the agent.ps1 it writes contains it. Once the running Agent reported its claimed work it writes the agent
 * to %ProgramData%\VControlHub\agent.ps1 and the credential to the restricted file next to it, registers a SYSTEM
 * scheduled task that starts at boot and restarts on failure, and starts it immediately.
 */
export function buildWindowsAgentInstaller(hubUrl: string) {
  const agentBase64 = Buffer.from(buildAgentPowerShell(hubUrl), "utf8").toString("base64");
  const install = [
    `$taskName = ${JSON.stringify(AGENT_WINDOWS_TASK_NAME)}`,
    ...awaitAgentHandover(hubUrl, WINDOWS_AGENT_VERSION, "('Bearer ' + $Token)"),
    "# An installed Agent keeps its old token in memory, and Start-ScheduledTask",
    "# ignores a task that is still running: stop it, and let it end, before replacing it.",
    "try {",
    "  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
    "  for ($i = 0; $i -lt 20 -and (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue).State -eq 'Running'; $i++) { Start-Sleep -Milliseconds 500 }",
    "} catch { }",
    "$agentDir = Join-Path $env:ProgramData 'VControlHub'",
    "New-Item -ItemType Directory -Path $agentDir -Force | Out-Null",
    PROTECT_WINDOWS_AGENT_PATH,
    "Protect-AgentPath $agentDir $true",
    "$agentPath = Join-Path $agentDir 'agent.ps1'",
    `$credentialPath = Join-Path $agentDir '${SCRIPT_AGENT_CREDENTIAL_FILE}'`,
    "# Each file is created anew, empty and restricted, before it holds the agent or the credential: an old read",
    "# handle or hard link never sees the new credential.",
    "foreach ($path in @($agentPath, $credentialPath)) {",
    "  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }",
    "  [IO.File]::Open($path, [IO.FileMode]::CreateNew).Dispose()",
    "  Protect-AgentPath $path $false",
    "}",
    `[System.IO.File]::WriteAllBytes($agentPath, [Convert]::FromBase64String(${JSON.stringify(agentBase64)}))`,
    "[System.IO.File]::WriteAllText($credentialPath, $Token)",
    "# The removal the hub sends this Agent later checks the SHA-256 of its credential against this stamp.",
    "$sha = [Security.Cryptography.SHA256]::Create()",
    "try { $identity = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Token))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }",
    "$stamp = Join-Path $agentDir 'install-id'",
    "if (Test-Path -LiteralPath $stamp) { Remove-Item -LiteralPath $stamp -Force }",
    "[System.IO.File]::WriteAllText($stamp, $identity)",
    "$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $agentPath + '\"')",
    "$trigger = New-ScheduledTaskTrigger -AtStartup",
    "# A zero execution time limit means none: the Agent runs as long as the machine does.",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)",
    "Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User 'SYSTEM' -RunLevel Highest -Force | Out-Null",
    "Start-ScheduledTask -TaskName $taskName",
    ...forgetInstallLine(),
    "Write-Output 'VControlHub agent installed and started.'",
  ];
  return [
    "# VControlHub Windows agent installer. The install command on the server page runs it in an elevated PowerShell",
    "# and passes the credential as its argument.",
    "param([string]$Token)",
    "$ErrorActionPreference = 'Stop'",
    "$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())",
    "if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {",
    "  Write-Error 'VControlHub agent setup requires an elevated (Administrator) PowerShell.'",
    "  exit 1",
    "}",
    "if ($Token -cnotmatch '^vca_[^_]+_install-[A-Za-z0-9_-]+$') {",
    "  throw 'Run the install command exactly as the server page shows it: it passes this installer its credential.'",
    "}",
    withWindowsAgentInstallLock(install.join("\n")),
  ].join("\n");
}

// compat(remove by 2027-06-30): legacy script agent sunset
/**
 * Windows nodes cannot be pushed an agent over SSH (they only have an RDP
 * channel). Instead we stage a candidate token and hand the operator a single
 * PowerShell one-liner that downloads the installer from the authenticated
 * bootstrap endpoint and runs it on the Windows machine with the token as its
 * argument. The running Agent keeps its credential until the new one connects
 * and the old one drained.
 */
export function prepareWindowsAgentInstall(serverId: string, teamId?: string | null, scope: Prisma.ServerWhereInput = {}) {
  return withServerLifecycleLock(serverId, () => prepareWindowsAgentInstallUnderLock(serverId, teamId, scope));
}

async function prepareWindowsAgentInstallUnderLock(serverId: string, teamId?: string | null, scope: Prisma.ServerWhereInput = {}) {
  const hubUrl = config.app.baseUrl;
  if (!hubUrl) throw new Error("The hub address is not configured: set DOMAIN or APP_BASE_URL to install Agent mode");
  const parsed = new URL(hubUrl);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new Error("Agent hub URL must use HTTPS");
  }
  const staged = await prisma.$transaction(tx => stageWindowsAgentToken(tx, serverId, { ...scope, teamId }));
  if (!staged) throw new Error("Server not found");
  const { token } = staged;
  const bootstrapUrl = new URL("/api/agent/v1/bootstrap", hubUrl).toString();
  return { installCommand: windowsInstallCommand(bootstrapUrl, token), bootstrapUrl, expiresAt: staged.expiresAt };
}
