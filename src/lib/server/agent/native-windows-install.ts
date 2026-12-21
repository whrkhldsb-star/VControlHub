import { PROTECT_WINDOWS_AGENT_PATH, windowsAgentTaskSteps } from "@/lib/agent-install/service-templates";
import { writeAuditLog } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverProfileTeamWhere } from "@/lib/auth/team-scope";
import { config } from "@/lib/config/env";
import { prisma } from "@/lib/db";
import { BusinessError, ForbiddenError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { withServerLifecycleLock } from "@/lib/ssh/lifecycle-lock";
import { powershellLiteral, removeWindowsAgent, withWindowsAgentInstallLock } from "../agent-lifecycle-scripts";
import { AGENT_WINDOWS_TASK_NAME } from "./constants";
import { POWERSHELL_ENABLE_TLS12 } from "./host-scripts";
import { stageUnifiedAgentToken } from "./identity";
import { nativeWindowsAgentRelease, type NativeAgentArchitecture } from "./native-release";
import { agentHubOrigin, buildUnifiedAgentConfig } from "./unified-config";
import { awaitAgentHandover } from "./windows-install";

/** Stands in for the credential in the configuration the installer writes; the install command supplies it. */
const CREDENTIAL_SLOT = "vca_CREDENTIAL_SLOT";
/** Seconds the new task has to stay running in a row before the installer reports success. */
const RUNNING_SECONDS = 5;

/**
 * The credential travels to the installer as an argument of the one-line command, so the installer text the hub
 * serves never contains it: Windows PowerShell writes the text of scripts it considers suspicious to an event log
 * that every interactive user can read, and other hosts log all script text.
 */
function nativeWindowsInstallCommand(bootstrapUrl: string, token: string) {
  const download = `Invoke-RestMethod -UseBasicParsing -Uri ${powershellLiteral(bootstrapUrl)} -Headers @{ Authorization = ${powershellLiteral(`Bearer ${token}`)} }`;
  return `${POWERSHELL_ENABLE_TLS12}; & ([scriptblock]::Create((${download}))) ${powershellLiteral(token)}`;
}

/**
 * PSReadLine saved the pasted line, credential included, to the user's history file before the installer ran. Once
 * the Agent runs with that credential the line is no longer needed: it goes from the file. After a failure the line
 * stays, so the operator can run it again.
 */
function forgetInstallLine() {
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

/**
 * Installer served by GET /api/agent/v1/bootstrap for a unified credential of a Windows server. It obtains the pinned
 * program and checks it before it changes anything, lets the hub confirm that the running Agent (script or native)
 * drained, replaces it, and starts vch-agent as a SYSTEM task without update helpers: no signed update manifest exists
 * yet. Running it again after a failure repeats every step. Null while no build is pinned or the hub is not an HTTPS
 * origin, which the Agent would refuse.
 */
export function buildNativeWindowsAgentInstaller(hubUrl: string) {
  const release = nativeWindowsAgentRelease();
  const hub = agentHubOrigin.safeParse(hubUrl);
  if (!release || !hub.success) return null;
  const agentConfig = buildUnifiedAgentConfig({ hub: hub.data, control: { token: CREDENTIAL_SLOT } });
  const program = (arch: NativeAgentArchitecture) => {
    const { url, size, sha256 } = release.programs[arch];
    return `${arch} = @{ url = ${powershellLiteral(url)}; size = ${size}; sha256 = ${powershellLiteral(sha256)} }`;
  };
  const install = [
    "Write-Output 'Waiting until the running Agent finished its claimed work and the hub handed this server over...'",
    ...awaitAgentHandover(hub.data, release.version, "('Bearer ' + $Token)"),
    "try {",
    ...removeWindowsAgent(AGENT_WINDOWS_TASK_NAME),
    "$dir = Join-Path $env:ProgramFiles 'VControlHub'",
    "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
    PROTECT_WINDOWS_AGENT_PATH,
    "Protect-AgentPath $dir $true",
    "$binary = Join-Path $dir 'vch-agent.exe'",
    "$config = Join-Path $dir 'agent.json'",
    "# Each file is created empty and restricted before it holds the program or the credential.",
    "foreach ($path in @($binary, $config)) {",
    "  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }",
    "  [IO.File]::Open($path, [IO.FileMode]::CreateNew).Dispose()",
    "  Protect-AgentPath $path $false",
    "}",
    "[IO.File]::WriteAllBytes($binary, $bytes)",
    `[IO.File]::WriteAllText($config, ${powershellLiteral(agentConfig)}.Replace(${powershellLiteral(CREDENTIAL_SLOT)}, $Token))`,
    ...windowsAgentTaskSteps("vch-agent", false),
    "# The Agent ends within a second when it refuses its configuration or the hub refuses its credential.",
    "$running = 0",
    `for ($i = 0; $i -lt 30 -and $running -lt ${RUNNING_SECONDS}; $i++) {`,
    "  Start-Sleep -Seconds 1",
    "  $state = (Get-ScheduledTask -TaskName $taskName -TaskPath '\\').State",
    "  if ($state -eq 'Running') { $running++ } else { $running = 0 }",
    "}",
    `if ($running -lt ${RUNNING_SECONDS}) {`,
    "  throw ('The vch-agent task did not keep running (state ' + $state + ', last result ' + (Get-ScheduledTaskInfo -TaskName $taskName -TaskPath '\\').LastTaskResult + ').')",
    "}",
    "} catch {",
    "  throw ('The hub moved this server to the new credential, but setup stopped: ' + $_.Exception.Message + ' The server stays offline until this command runs to the end: fix the cause and run the same command again.')",
    "}",
    ...forgetInstallLine(),
    "Write-Output ('VControlHub native Agent ' + $version + ' is installed and running. Refresh the server page: the Agent shows as online within a minute.')",
  ];
  return [
    "# VControlHub native Windows Agent installer. The install command on the server page runs it in an elevated",
    "# PowerShell and passes the credential as its argument.",
    "param([string]$Token)",
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())",
    "if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {",
    "  throw 'VControlHub agent setup requires an elevated (Administrator) PowerShell.'",
    "}",
    "if ($Token -cnotmatch '^vca_[^_]+_unified-[A-Za-z0-9_-]+$') {",
    "  throw 'Run the install command exactly as the server page shows it: it passes this installer its credential.'",
    "}",
    `$version = ${powershellLiteral(release.version)}`,
    "$programs = @{",
    program("amd64"),
    program("arm64"),
    "}",
    "$arch = $env:PROCESSOR_ARCHITECTURE",
    "$program = if ($arch -eq 'AMD64') { $programs.amd64 } elseif ($arch -eq 'ARM64') { $programs.arm64 } else { $null }",
    "if (-not $program) {",
    "  throw ('The native Agent runs on 64-bit Windows with an AMD64 or ARM64 processor, but this PowerShell reports ' + $arch + '. Run the command in 64-bit Windows PowerShell.')",
    "}",
    "# Read the program and check it against the build this hub pins before changing anything.",
    "$source = $env:VCH_AGENT_EXE",
    "try {",
    "  if ($source) {",
    "    $file = Get-Item -LiteralPath $source",
    "    if ($file.Length -ne $program.size) { throw ('it has ' + $file.Length + ' bytes') }",
    "    $bytes = [IO.File]::ReadAllBytes($file.FullName)",
    "  } else {",
    "    $source = $program.url",
    "    Write-Output ('Downloading ' + $source)",
    "    $client = New-Object Net.WebClient",
    "    try {",
    "      $stream = $client.OpenRead($source)",
    "      try {",
    "        $bytes = New-Object byte[] $program.size",
    "        $read = 0",
    "        while ($read -lt $bytes.Length) {",
    "          $count = $stream.Read($bytes, $read, $bytes.Length - $read)",
    "          if ($count -le 0) { break }",
    "          $read += $count",
    "        }",
    "        if ($read -ne $bytes.Length -or $stream.ReadByte() -ne -1) { throw 'its size differs from the pinned build' }",
    "      } finally { $stream.Dispose() }",
    "    } finally { $client.Dispose() }",
    "  }",
    "} catch {",
    "  throw ('Could not read vch-agent from ' + $source + ' (' + $_.Exception.Message + '). Nothing was changed. If this host cannot reach GitHub, download ' + $program.url + ' on another computer, copy it here and set $env:VCH_AGENT_EXE to its full path before running the command again.')",
    "}",
    "$sha = [Security.Cryptography.SHA256]::Create()",
    "try { $digest = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }",
    "if ($bytes.Length -ne $program.size -or $digest -ne $program.sha256) {",
    "  throw ($source + ' is not the vch-agent build this hub pins (' + $version + ', ' + $program.size + ' bytes, SHA-256 ' + $program.sha256 + '). Nothing was changed.')",
    "}",
    withWindowsAgentInstallLock(install.join("\n")),
  ].join("\n");
}

/**
 * Stages a unified credential for 15 minutes and returns the one-line command that installs the pinned native Agent
 * with it. The running Agent keeps its credential, without new work, until the installer's handover succeeds.
 */
export function prepareNativeWindowsAgentInstall(serverId: string, session: SessionPayload, teamId: string | null) {
  if (!sessionHasPermission(session, "server:write")) {
    throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  }
  const release = nativeWindowsAgentRelease();
  if (!release) throw new BusinessError(t("backend.server.nativeAgentUnpublished"));
  const hub = agentHubOrigin.safeParse(config.app.baseUrl);
  if (!hub.success) throw new BusinessError(t("backend.server.agentHubOrigin"));
  return withServerLifecycleLock(serverId, () => prisma.$transaction(async tx => {
    const staged = await stageUnifiedAgentToken(tx, serverId, { ...serverProfileTeamWhere(session), teamId });
    // Throwing rolls the staging back, and with it the older candidate it superseded.
    if (staged.operatingSystem !== "WINDOWS") throw new BusinessError(t("backend.server.nativeWindowsInstallOnly"));
    await writeAuditLog({
      actorType: "USER", actorId: session.userId, teamId: staged.teamId, action: "server.agent_handover_staged",
      severity: "WARNING", detail: { serverId, expiresAt: staged.expiresAt, installer: "windows-native", release: release.tag },
    }, tx);
    const bootstrapUrl = new URL("/api/agent/v1/bootstrap", hub.data).toString();
    return { installCommand: nativeWindowsInstallCommand(bootstrapUrl, staged.token), expiresAt: staged.expiresAt };
  }));
}
