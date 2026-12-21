export const PROTECT_WINDOWS_AGENT_PATH = `function Protect-AgentPath($Path, [bool]$Directory) {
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
}`;

type AgentProgram = "vch-files" | "vch-agent";
const configName = { "vch-files": "file-agent.json", "vch-agent": "agent.json" } as const;

/**
 * The independent copy of vch-agent that the update and recovery units run. The Agent publishes it (by rename)
 * before it starts each update, and swapping the service executable never touches it, so an interrupted swap is
 * undone by the build that was healthy before the swap began.
 */
const LINUX_RECOVERY_COPY = "/usr/local/bin/vch-agent-recovery";
const LINUX_HANDOVER_ARGS = "-config /etc/vcontrolhub/agent.json -state-dir /var/lib/vch-agent";

/** Run in a separate unit so stopping the main service cannot kill the updater. */
export function buildLinuxAgentUpdateUnit() {
  return [
    "[Unit]",
    "Description=Apply verified VControlHub Agent update",
    // A killed, timed-out or failed update leaves the handover journal for the recovery unit.
    "OnFailure=vch-agent-recover.service",
    "",
    "[Service]",
    "Type=oneshot",
    "TimeoutStartSec=10min",
    "UMask=0077",
    "NoNewPrivileges=true",
    `ExecStart=${LINUX_RECOVERY_COPY} ${LINUX_HANDOVER_ARGS} -apply-update /usr/local/bin/vch-agent`,
    "",
  ].join("\n");
}

/** Restores the verified previous executable after an interrupted handover: at boot and after a failed update unit. */
export function buildLinuxAgentRecoveryUnit() {
  return [
    "[Unit]",
    "Description=Recover an interrupted VControlHub Agent update",
    // Until the first update publishes the recovery copy there is no handover to recover; skip instead of failing.
    `ConditionPathExists=${LINUX_RECOVERY_COPY}`,
    "",
    "[Service]",
    "Type=oneshot",
    "TimeoutStartSec=10min",
    "UMask=0077",
    "NoNewPrivileges=true",
    `ExecStart=${LINUX_RECOVERY_COPY} ${LINUX_HANDOVER_ARGS} -recover-update /usr/local/bin/vch-agent`,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

export function buildLinuxAgentUnit(program: AgentProgram, allowInsecureHttp = false, config = "/etc/vcontrolhub/" + configName[program]) {
  const unified = program === "vch-agent";
  const options = unified ? " -state-dir /var/lib/vch-agent" : allowInsecureHttp ? " -allow-insecure-http" : "";
  return [
    "[Unit]",
    `Description=VControlHub ${program}`,
    "Wants=network-online.target",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...(unified ? ["StateDirectory=vch-agent", "StateDirectoryMode=0700"] : ["User=vch-files", "Group=vch-files"]),
    "UMask=0077",
    "NoNewPrivileges=true",
    ...(unified ? [] : ["PrivateTmp=true", "ProtectSystem=full"]),
    "ProtectKernelModules=true",
    "ProtectKernelTunables=true",
    `ExecStart=/usr/local/bin/${program} -config ${config}${options}`,
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

/**
 * The unified installer provisions its own files. Pairing supplies a fresh files-only config; its `suffix` names
 * one share, whose task, program copy and config are its own so a second share never touches the first.
 */
export function buildWindowsAgentTask(program: AgentProgram, updates = false, fileSetup?: { json: string; allowInsecureHttp: boolean; suffix?: string }) {
  return ["$ErrorActionPreference = 'Stop'", PROTECT_WINDOWS_AGENT_PATH, ...windowsAgentTaskSteps(program, updates, fileSetup)].join("\n");
}

/** The same task for a script that already defined Protect-AgentPath, to restrict the files it writes first. */
export function windowsAgentTaskSteps(program: AgentProgram, updates = false, fileSetup?: { json: string; allowInsecureHttp: boolean; suffix?: string }) {
  const setup = program === "vch-files" ? fileSetup : undefined;
  const suffix = setup?.suffix && /^-[a-f0-9]{8}$/.test(setup.suffix) ? setup.suffix : "";
  return [
    `$taskName = '${program}${suffix}'`,
    "$dir = Join-Path $env:ProgramFiles 'VControlHub'",
    `$binary = Join-Path $dir '${program}${suffix}.exe'`,
    `$config = Join-Path $dir '${configName[program].replace(".json", suffix + ".json")}'`,
    ...(setup ? [
      "# The task runs as SYSTEM so it can open the shared directory whichever account owns it. vch-files serves",
      "# only the configured root, and its program and configuration stay readable by SYSTEM and Administrators only.",
    ] : []),
    ...(setup ? ["New-Item -ItemType Directory -Force -Path $dir | Out-Null"] : []),
    "Protect-AgentPath $dir $true",
    ...(setup ? [
      "if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $taskName }",
      "foreach ($path in @($binary, $config)) { if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force } }",
      "Copy-Item -LiteralPath '.\\vch-files.exe' -Destination $binary",
      "[IO.File]::Open($config, [IO.FileMode]::CreateNew).Dispose()",
    ] : []),
    "Protect-AgentPath $binary $false",
    "Protect-AgentPath $config $false",
    ...(setup ? ["$json = @'", setup.json, "'@", "[System.IO.File]::WriteAllText($config, $json)"] : []),
    `$arguments = '-config "' + $config + '"${setup?.allowInsecureHttp ? " -allow-insecure-http" : ""}'`,
    "$action = New-ScheduledTaskAction -Execute $binary -Argument $arguments",
    "$trigger = New-ScheduledTaskTrigger -AtStartup",
    "$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries",
    "Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User 'SYSTEM' -RunLevel Highest -Force | Out-Null",
    ...(program === "vch-agent" && updates ? [
      // A running Windows executable cannot replace itself.
      "$helper = Join-Path $dir 'vch-agent-update.exe'",
      "Copy-Item -LiteralPath $binary -Destination $helper -Force",
      "Protect-AgentPath $helper $false",
      `$apply = New-ScheduledTaskAction -Execute $helper -Argument ($arguments + ' -apply-update "' + $binary + '"')`,
      "Register-ScheduledTask -TaskName 'vch-agent-update' -Action $apply -User 'SYSTEM' -RunLevel Highest -Force | Out-Null",
      // At boot and every 15 minutes the same copy restores an Agent left mid-handover; with no journal it exits at once.
      `$recover = New-ScheduledTaskAction -Execute $helper -Argument ($arguments + ' -recover-update "' + $binary + '"')`,
      "$recoverTriggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)))",
      "$recoverSettings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries",
      "Register-ScheduledTask -TaskName 'vch-agent-recover' -Action $recover -Trigger $recoverTriggers -Settings $recoverSettings -User 'SYSTEM' -RunLevel Highest -Force | Out-Null",
    ] : []),
    "Start-ScheduledTask -TaskName $taskName",
  ];
}
