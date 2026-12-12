import type { Prisma } from "@prisma/client";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { BusinessError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { withWindowsAgentInstallLock } from "../agent-lifecycle-scripts";
import { withServerLifecycleLock } from "../lifecycle-lock";
import { AGENT_WINDOWS_TASK_NAME } from "./constants";
import { POWERSHELL_ENABLE_TLS12 } from "./host-scripts";
import { issueServerAgentToken, tokenHash } from "./identity";
import { buildAgentPowerShell } from "./powershell";

/**
 * Installer script served by GET /api/agent/v1/bootstrap. The user runs the
 * one-liner from prepareWindowsAgentInstall in an elevated PowerShell on the
 * Windows machine; it writes the agent (with embedded token) to
 * %ProgramData%\VControlHub\agent.ps1, registers a SYSTEM scheduled task that
 * starts at boot and restarts on failure, and starts it immediately.
 */
export function buildWindowsAgentInstaller(hubUrl: string, token: string) {
  const agentBase64 = Buffer.from(buildAgentPowerShell(hubUrl, token), "utf8").toString("base64");
  return withWindowsAgentInstallLock([
    "# VControlHub Windows agent installer - run in an elevated PowerShell.",
    "$ErrorActionPreference = 'Stop'",
    "$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())",
    "if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {",
    "  Write-Error 'VControlHub agent setup requires an elevated (Administrator) PowerShell.'",
    "  exit 1",
    "}",
    `$taskName = ${JSON.stringify(AGENT_WINDOWS_TASK_NAME)}`,
    "# An installed Agent keeps its old token in memory, and Start-ScheduledTask",
    "# ignores a task that is still running: stop it, and let it end, before replacing it.",
    "try {",
    "  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue",
    "  for ($i = 0; $i -lt 20 -and (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue).State -eq 'Running'; $i++) { Start-Sleep -Milliseconds 500 }",
    "} catch { }",
    "$agentDir = Join-Path $env:ProgramData 'VControlHub'",
    "New-Item -ItemType Directory -Path $agentDir -Force | Out-Null",
    `function Protect-AgentPath($Path, [bool]$Directory) {
  $item = Get-Item -Force -LiteralPath $Path
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected Agent installation reparse point' }
  $trusted = @('S-1-5-18', 'S-1-5-32-544')
  $rights = if ($Directory) { '(OI)(CI)F' } else { 'F' }
  & icacls.exe $Path /setowner '*S-1-5-32-544' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Cannot secure Agent installation owner' }
  & icacls.exe $Path /inheritance:r /grant:r ("*S-1-5-18:" + $rights) ("*S-1-5-32-544:" + $rights) | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Cannot secure Agent installation permissions' }
  $sidType = [Security.Principal.SecurityIdentifier]
  $acl = if ($Directory) { [IO.Directory]::GetAccessControl($Path) } else { [IO.File]::GetAccessControl($Path) }
  foreach ($rule in $acl.GetAccessRules($true, $false, $sidType)) {
    if ($rule.IdentityReference.Value -notin $trusted) {
      & icacls.exe $Path /remove ('*' + $rule.IdentityReference.Value) | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'Cannot remove old Agent installation permissions' }
    }
  }
  $acl = if ($Directory) { [IO.Directory]::GetAccessControl($Path) } else { [IO.File]::GetAccessControl($Path) }
  $rules = @($acl.GetAccessRules($true, $true, $sidType))
  if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sidType).Value -ne 'S-1-5-32-544' -or $rules.Count -ne 2) { throw 'Unexpected Agent installation ACL' }
  foreach ($sid in $trusted) {
    $allowed = @($rules | Where-Object { $_.IdentityReference.Value -eq $sid -and $_.AccessControlType -eq 'Allow' -and $_.FileSystemRights -eq 'FullControl' -and !$_.IsInherited -and $_.PropagationFlags -eq 'None' })
    if ($allowed.Count -ne 1 -or ($Directory -and [int]$allowed[0].InheritanceFlags -ne 3)) { throw 'Agent installation ACL verification failed' }
  }
}`,
    "Protect-AgentPath $agentDir $true",
    "$agentPath = Join-Path $agentDir 'agent.ps1'",
    // Replace legacy files so an old read handle or hard link cannot see the new token.
    "if (Test-Path -LiteralPath $agentPath) { Remove-Item -LiteralPath $agentPath -Force }",
    "[IO.File]::Open($agentPath, [IO.FileMode]::CreateNew).Dispose()",
    "Protect-AgentPath $agentPath $false",
    `[System.IO.File]::WriteAllBytes($agentPath, [Convert]::FromBase64String(${JSON.stringify(agentBase64)}))`,
    "$stamp = Join-Path $agentDir 'install-id'",
    "if (Test-Path -LiteralPath $stamp) { Remove-Item -LiteralPath $stamp -Force }",
    `[System.IO.File]::WriteAllText($stamp, '${tokenHash(token)}')`,
    "$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"' + $agentPath + '\"')",
    "$trigger = New-ScheduledTaskTrigger -AtStartup",
    "# A zero execution time limit means none: the Agent runs as long as the machine does.",
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)",
    "Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User 'SYSTEM' -RunLevel Highest -Force | Out-Null",
    "Start-ScheduledTask -TaskName $taskName",
    "Write-Output 'VControlHub agent installed and started.'",
  ].join("\n"));
}

/**
 * Windows nodes cannot be pushed an agent over SSH (they only have an RDP
 * channel). Instead we issue a token and hand the operator a single
 * PowerShell one-liner that downloads the installer from the authenticated
 * bootstrap endpoint and runs it on the Windows machine.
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
  const server = await prisma.server.findUnique({
    where: { ...scope, id: serverId, teamId },
    select: { operatingSystem: true, managementMode: true },
  });
  if (!server) throw new Error("Server not found");
  if (server.operatingSystem !== "WINDOWS") throw new BusinessError(t("backend.server.agentManualInstall"));
  if (server.managementMode !== "AGENT") throw new BusinessError(t("backend.server.agentModeRequired"));
  const token = await issueServerAgentToken(serverId, { ...scope, teamId, operatingSystem: "WINDOWS" });
  const bootstrapUrl = new URL("/api/agent/v1/bootstrap", hubUrl).toString();
  const installCommand = `${POWERSHELL_ENABLE_TLS12}; & ([scriptblock]::Create((Invoke-RestMethod -UseBasicParsing -Uri '${bootstrapUrl}' -Headers @{ Authorization = 'Bearer ${token}' })))`;
  return { installCommand, bootstrapUrl };
}
