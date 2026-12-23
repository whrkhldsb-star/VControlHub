import type { HostedActionType } from "../hosted-tools";
import { encodePowerShellProgram } from "@/lib/command/template-command";
import { buildServiceCommand } from "@/lib/server-services";
import { normalizeShellLiteral } from "./command-text";

// ── Windows (Agent only): fixed, non-interactive PowerShell programs ──

/** Windows service names accepted by `check_service_status` (no quotes, wildcards or separators). */
export const WINDOWS_SERVICE_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Fixed status summary: no value of the request is interpolated into it. */
export const WINDOWS_STATUS_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$os = Get-CimInstance -ClassName Win32_OperatingSystem
$cs = Get-CimInstance -ClassName Win32_ComputerSystem
$cpu = Get-CimInstance -ClassName Win32_Processor | Measure-Object -Property LoadPercentage -Average
$up = (Get-Date) - $os.LastBootUpTime
'=== OS ==='
'{0} {1} (build {2})' -f $os.Caption, $os.Version, $os.BuildNumber
'Host: {0}' -f $cs.Name
'=== UPTIME ==='
'{0}d {1}h {2}m (since {3:u})' -f $up.Days, $up.Hours, $up.Minutes, $os.LastBootUpTime.ToUniversalTime()
'=== CPU ==='
'Load: {0}% across {1} logical processors' -f [math]::Round([double]$cpu.Average, 1), $cs.NumberOfLogicalProcessors
'=== MEMORY ==='
$totalMb = [math]::Round([double]$os.TotalVisibleMemorySize / 1024)
$freeMb = [math]::Round([double]$os.FreePhysicalMemory / 1024)
'Total: {0} MB, Used: {1} MB, Free: {2} MB' -f $totalMb, ($totalMb - $freeMb), $freeMb
'=== DISK ==='
Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object {
  '{0} {1:N1} GB free of {2:N1} GB' -f $_.DeviceID, ([double]$_.FreeSpace / 1GB), ([double]$_.Size / 1GB)
}`;

/** Fixed service probe; the (strictly validated) name is the only value placed in it, as a literal. */
export function windowsServiceStatusScript(serviceName: string): string | null {
  if (!WINDOWS_SERVICE_NAME_REGEX.test(serviceName)) return null;
  return String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$name = '${serviceName}'
$svc = Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + $name + "'")
if (-not $svc) { [Console]::Error.WriteLine('Service not found: ' + $name); exit 4 }
'Name: ' + $svc.Name
'DisplayName: ' + $svc.DisplayName
'State: ' + $svc.State
'StartMode: ' + $svc.StartMode
'Status: ' + $svc.Status
'ProcessId: ' + $svc.ProcessId`;
}

/** Hosted tools a Windows Agent target supports; every other tool is Linux-only. */
export const WINDOWS_SUPPORTED_ACTION_TYPES: ReadonlySet<HostedActionType> = new Set<HostedActionType>([
  "get_status",
  "check_service_status",
  "restart_service",
  "execute_command",
]);

export function buildWindowsCommand(actionType: HostedActionType, params: Record<string, unknown>): string | null {
  switch (actionType) {
    case "get_status":
      return encodePowerShellProgram(WINDOWS_STATUS_SCRIPT);
    case "check_service_status": {
      const name = typeof params.serviceName === "string" ? params.serviceName.trim() : "";
      const script = windowsServiceStatusScript(name);
      return script ? encodePowerShellProgram(script) : null;
    }
    case "restart_service": {
      // The services page's builder: the same validated name, the same line, the dependents started again.
      const name = typeof params.serviceName === "string" ? params.serviceName.trim() : "";
      try {
        return buildServiceCommand({ operatingSystem: "WINDOWS", osDialect: null, username: "" }, "restart", name).command;
      } catch {
        return null;
      }
    }
    case "execute_command": {
      // The reviewed command, exactly: never wrapped, quoted or otherwise changed.
      const command = normalizeShellLiteral(params.command);
      return command?.trim() ? command : null;
    }
    default:
      return null;
  }
}
