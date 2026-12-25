/**
 * The short read the scheduled check runs on a server: only the marked services, with the list's own parsers, the
 * same name checks and the same quoting. Pure; the check runs it over the direct channel.
 */
import { shellQuote } from "@/lib/shell-quote";
import { checkedServiceName } from "./commands";
import { NO_SYSTEMD_MARK, parseSystemdBlocks, SYSTEMD_PROPERTIES, systemdServiceOf } from "./systemd";
import type { ServiceSystem } from "./types";
import { parseWindowsServices } from "./windows";
import type { WatchedState } from "./watch-types";

/** What one read saw of one marked service. */
export type WatchReading = { name: string; state: WatchedState; exitCode: number | null; since: string | null };

/** `Names` matches a unit asked for by an alias (`sshd.service` on Debian is `ssh.service`). */
export function systemdWatchProgram(names: readonly string[]): string {
  const units = names.map((name) => shellQuote(checkedServiceName("systemd", name))).join(" ");
  return [
    `if [ ! -d /run/systemd/system ]; then echo '${NO_SYSTEMD_MARK}'; exit 0; fi`,
    `LC_ALL=C TZ=UTC systemctl show --no-pager --property=Names,${SYSTEMD_PROPERTIES} -- ${units}`,
  ].join("; ");
}

/**
 * The named services and the start time of their processes only. The names are single-quoted literals (the name check
 * leaves no quote, wildcard or backslash in them), and the WQL filter is joined from them, never interpolated.
 */
export function windowsWatchScript(names: readonly string[]): string {
  const literals = names.map((name) => `'${checkedServiceName("windows", name)}'`).join(", ");
  return String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$names = @(${literals})
$filter = ($names | ForEach-Object { "Name='" + $_ + "'" }) -join ' OR '
$services = @(Get-CimInstance -ClassName Win32_Service -Filter $filter)
$ids = @($services | Where-Object { $_.ProcessId -gt 0 } | ForEach-Object { 'ProcessId=' + [int]$_.ProcessId })
$started = @{}
if ($ids.Count -gt 0) { Get-CimInstance -ClassName Win32_Process -Filter ($ids -join ' OR ') | ForEach-Object { $started[[int]$_.ProcessId] = $_.CreationDate } }
$rows = @($services | ForEach-Object {
  $since = $null
  if ($_.ProcessId -gt 0 -and $started.ContainsKey([int]$_.ProcessId)) { $since = $started[[int]$_.ProcessId].ToUniversalTime().ToString('o') }
  [pscustomobject]@{ Name = $_.Name; DisplayName = $_.DisplayName; State = $_.State; StartMode = $_.StartMode; Delayed = $_.DelayedAutoStart; ExitCode = $_.ExitCode; SpecificExitCode = $_.ServiceSpecificExitCode; Since = $since }
})
$json = ConvertTo-Json -InputObject $rows -Compress -Depth 2
[regex]::Replace($json, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })`;
}

/**
 * systemd prints one block for every name it was given, a removed unit with `LoadState=not-found`. A name without a
 * block means the answer is incomplete: null, and nothing is concluded from it.
 */
export function parseSystemdWatch(output: string, names: readonly string[]): WatchReading[] | null {
  if (output.includes(NO_SYSTEMD_MARK)) return null;
  const units = parseSystemdBlocks(output);
  const readings: WatchReading[] = [];
  for (const name of names) {
    const unit = units.find((block) => block.Id === name || (block.Names ?? "").split(/\s+/).includes(name));
    if (!unit) return null;
    if (unit.LoadState === "not-found") {
      readings.push({ name, state: "gone", exitCode: null, since: null });
      continue;
    }
    const service = systemdServiceOf(unit, unit.UnitFileState ?? "");
    readings.push({ name, state: service.state, exitCode: service.exitCode, since: service.since });
  }
  return readings;
}

/** The query names every marked service: one Windows does not return no longer exists. Null for an unreadable answer. */
export function parseWindowsWatch(output: string, names: readonly string[]): WatchReading[] | null {
  const services = parseWindowsServices(output);
  if (!services) return null;
  return names.map((name) => {
    const service = services.find((row) => row.name.toLowerCase() === name.toLowerCase());
    return service ? { name, state: service.state, exitCode: service.exitCode, since: service.since } : { name, state: "gone", exitCode: null, since: null };
  });
}

export function watchProgram(system: ServiceSystem, names: readonly string[]): string {
  return system === "windows" ? windowsWatchScript(names) : systemdWatchProgram(names);
}

export function parseWatch(system: ServiceSystem, output: string, names: readonly string[]): WatchReading[] | null {
  return system === "windows" ? parseWindowsWatch(output, names) : parseSystemdWatch(output, names);
}
