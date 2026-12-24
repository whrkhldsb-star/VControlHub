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
type FileSetup = { json: string; allowInsecureHttp: boolean; suffix?: string };
const configName = { "vch-files": "file-agent.json", "vch-agent": "agent.json" } as const;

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
export function buildWindowsAgentTask(program: AgentProgram, fileSetup?: FileSetup) {
  return ["$ErrorActionPreference = 'Stop'", PROTECT_WINDOWS_AGENT_PATH, ...windowsAgentTaskSteps(program, fileSetup)].join("\n");
}

/** The same task for a script that already defined Protect-AgentPath, to restrict the files it writes first. */
export function windowsAgentTaskSteps(program: AgentProgram, fileSetup?: FileSetup) {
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
    "Start-ScheduledTask -TaskName $taskName",
  ];
}
