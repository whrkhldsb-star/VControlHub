import { PROTECT_WINDOWS_AGENT_PATH } from "./host-scripts";

type AgentProgram = "vch-files" | "vch-agent";
const configName = { "vch-files": "file-agent.json", "vch-agent": "agent.json" } as const;

export function buildLinuxAgentUnit(program: AgentProgram) {
  const unified = program === "vch-agent";
  const config = "/etc/vcontrolhub/" + configName[program];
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
    "PrivateTmp=true",
    "ProtectSystem=full",
    "ProtectKernelModules=true",
    "ProtectKernelTunables=true",
    `ExecStart=/usr/local/bin/${program} -config ${config}${unified ? " -state-dir /var/lib/vch-agent" : ""}`,
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

/** Run in a separate unit so stopping the main service cannot kill the updater. */
export function buildLinuxAgentUpdateUnit() {
  return [
    "[Unit]",
    "Description=Apply verified VControlHub Agent update",
    "",
    "[Service]",
    "Type=oneshot",
    "TimeoutStartSec=10min",
    "UMask=0077",
    "NoNewPrivileges=true",
    "ExecStart=/usr/local/bin/vch-agent -config /etc/vcontrolhub/agent.json -state-dir /var/lib/vch-agent -apply-update /usr/local/bin/vch-agent",
    "",
  ].join("\n");
}

/** The binaries and config are provisioned in the protected installation directory. */
export function buildWindowsAgentTask(program: AgentProgram, updates = false) {
  return [
    "$ErrorActionPreference = 'Stop'",
    PROTECT_WINDOWS_AGENT_PATH,
    `$taskName = '${program}'`,
    "$dir = Join-Path $env:ProgramFiles 'VControlHub'",
    `$binary = Join-Path $dir '${program}.exe'`,
    `$config = Join-Path $dir '${configName[program]}'`,
    "Protect-AgentPath $dir $true",
    "Protect-AgentPath $binary $false",
    "Protect-AgentPath $config $false",
    `$arguments = '-config "' + $config + '"'`,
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
    ] : []),
    "Start-ScheduledTask -TaskName $taskName",
  ].join("\n");
}
