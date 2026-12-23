/**
 * The services of a Windows server: the PowerShell programs that list them and read their log, the lines that change
 * them, and the parser of the list. Pure; the Agent runs them.
 */
import type { ManagedService, ServiceAction, ServiceStartup, ServiceState } from "./types";
import { actionsFor, isPlatformOwnService } from "./availability";

/**
 * A name PowerShell receives as a single-quoted literal: no quote of any kind (PowerShell also ends a literal at
 * `‘ ’ ‚ ‛`), no wildcard (`-Name` matches `* ? [ ]`), no control character, no path separator. Spaces, `$`,
 * parentheses, dots and the like stay: `MSSQL$SQLEXPRESS`, `Apache2.4`, `postgresql-x64-16`.
 */
const WINDOWS_SERVICE_NAME = /^[\p{L}\p{N}_.$()#@+,!{}~&;=%^-](?:[\p{L}\p{N} _.$()#@+,!{}~&;=%^-]{0,254}[\p{L}\p{N}_.$()#@+,!{}~&;=%^-])?$/u;

export function isWindowsServiceName(name: string): boolean {
	return WINDOWS_SERVICE_NAME.test(name);
}

const literal = (name: string) => `'${name}'`;

/**
 * The line each action runs. A restart with `-Force` stops the services that depend on this one and does not start
 * them again: the ones that were running are started again after it, so a restart leaves the server as it found it.
 * A stop has no `-Force`: while another running service depends on this one it is refused with Windows' own reason,
 * instead of taking the others down unasked.
 */
export function windowsServiceLine(action: ServiceAction, name: string): string {
	const n = literal(name);
	switch (action) {
		case "restart":
			return `$running = @(Get-Service -Name ${n} -DependentServices | Where-Object Status -eq 'Running'); Restart-Service -Name ${n} -Force; $running | Start-Service`;
		case "start":
			return `Start-Service -Name ${n}`;
		case "stop":
			return `Stop-Service -Name ${n}`;
		case "enable":
			return `Set-Service -Name ${n} -StartupType Automatic`;
		case "disable":
			return `Set-Service -Name ${n} -StartupType Manual`;
	}
}

/**
 * Every service with the start time of its process. JSON escapes everything outside ASCII, so a Chinese display name
 * arrives whatever code page the console has.
 */
export const WINDOWS_LIST_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$started = @{}
Get-CimInstance -ClassName Win32_Process | ForEach-Object { $started[[int]$_.ProcessId] = $_.CreationDate }
$rows = @(Get-CimInstance -ClassName Win32_Service | ForEach-Object {
  $since = $null
  if ($_.ProcessId -gt 0 -and $started.ContainsKey([int]$_.ProcessId)) { $since = $started[[int]$_.ProcessId].ToUniversalTime().ToString('o') }
  [pscustomobject]@{ Name = $_.Name; DisplayName = $_.DisplayName; State = $_.State; StartMode = $_.StartMode; Delayed = $_.DelayedAutoStart; ExitCode = $_.ExitCode; SpecificExitCode = $_.ServiceSpecificExitCode; Since = $since }
})
$json = ConvertTo-Json -InputObject $rows -Compress -Depth 2
[regex]::Replace($json, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })`;

/**
 * Why a service is what it is, newest first: the Service Control Manager's entries that name it, and from the
 * Application log what it wrote (as itself, under its display name or its program's name), what `nssm` wrote about it,
 * and the crashes of its program. A source nobody registered is found by the log's own filter only, and its text is in
 * the entry's data. `svchost` runs many services: its entries say nothing about one of them. An entry of the Service
 * Control Manager has the display name in the system's language, and the service's name in its data, as UTF-16 "name/4".
 * The Agent runs it under cmd.exe, which takes 8,191 characters: what the program is about is said here, not in it.
 */
export function windowsLogScript(name: string): string {
	return String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$name = ${literal(name)}
$display = (Get-Service -Name $name).DisplayName
function Said($e) { @($e.Properties | ForEach-Object { [string]$_.Value }) }
function Show($events) { foreach ($e in @($events)) { if ($e) {
  $text = if ($e.Message) { $e.Message } else { (Said $e) -join [char]10 }
  $level = if ($e.LevelDisplayName) { $e.LevelDisplayName } else { @{ 1 = 'Critical'; 2 = 'Error'; 3 = 'Warning' }[[int]$e.Level] }
  $text = @($text -split '\r?\n' | Where-Object { $_.Trim() } | Select-Object -First 6) -join ' | '
  '{0:yyyy-MM-dd HH:mm:ss} {1} {2}' -f $e.TimeCreated, $level, $text.Substring(0, [Math]::Min(600, $text.Length)) } } }
function Names($e) { $e.Properties.Count -gt 0 -and ($e.Properties[0].Value -eq $display -or ($e.Properties.Count -gt 2 -and $e.Properties[2].Value -is [byte[]] -and ([Text.Encoding]::Unicode.GetString($e.Properties[2].Value) -split '/')[0] -eq $name)) }
'== System / Service Control Manager =='
Show (Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Service Control Manager' } -MaxEvents 2000 -ErrorAction SilentlyContinue | Where-Object { Names $_ } | Select-Object -First 50)
'== Application / ' + $name + ' =='
$key = 'HKLM:\SYSTEM\CurrentControlSet\Services\' + $name
$programs = @((Get-ItemProperty -LiteralPath $key).ImagePath, (Get-ItemProperty -LiteralPath ($key + '\Parameters') -ErrorAction SilentlyContinue).Application |
  ForEach-Object { if ([Environment]::ExpandEnvironmentVariables([string]$_) -match '^"?([^"]+?\.exe)') { $Matches[1] } } |
  Where-Object { $_ -notmatch '\\(svchost|nssm)\.exe$' })
$files = @($programs | ForEach-Object { [IO.Path]::GetFileName($_) })
function Written($sources, $count) {
  $any = @($sources | Where-Object { $_ -and $_ -notmatch '[''"<>&]' } | Sort-Object -Unique | ForEach-Object { "@Name='" + $_ + "'" }) -join ' or '
  try { Get-WinEvent -LogName Application -FilterXPath ('*[System[Provider[' + $any + ']]]') -MaxEvents $count -ErrorAction Stop } catch {}
}
function About($e) {
  if ($e.ProviderName -eq 'nssm') { return (Said $e) -contains $name }
  $said = (Said $e) -join ' '
  $words = if ($e.ProviderName -eq '.NET Runtime') { $files | ForEach-Object { 'Application: ' + $_ } } else { $programs }
  @($words | Where-Object { $said.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0
}
$own = @(Written (@($name, $display) + @($files -replace '\.exe$', '')) 50)
$own += @(Written @('nssm', 'Application Error', '.NET Runtime') 500 | Where-Object { About $_ })
Show ($own | Sort-Object TimeCreated -Descending | Select-Object -First 50)`;
}

type Row = { Name?: unknown; DisplayName?: unknown; State?: unknown; StartMode?: unknown; Delayed?: unknown; ExitCode?: unknown; SpecificExitCode?: unknown; Since?: unknown };

const STATES: Record<string, ServiceState> = {
	Running: "running", Stopped: "stopped", Paused: "paused",
	"Start Pending": "starting", "Continue Pending": "starting", "Stop Pending": "stopping", "Pause Pending": "stopping",
};

const STARTUP: Record<string, ServiceStartup> = { Auto: "boot", Manual: "manual", Disabled: "disabled" };

/** 1077: "no attempts to start the service since the last boot", which a service started on demand also reports. */
const CLEAN_EXIT_CODES: ReadonlySet<number> = new Set([0, 1077]);

const text = (value: unknown) => (typeof value === "string" ? value : "");
const integer = (value: unknown) => (typeof value === "number" && Number.isInteger(value) ? value : null);

function serviceOf(row: Row): ManagedService | null {
	const name = text(row.Name);
	if (!name) return null;
	const startMode = text(row.StartMode);
	const startup = STARTUP[startMode] ?? "other";
	const exitCode = integer(row.ExitCode);
	let state = STATES[text(row.State)] ?? "stopped";
	// Automatic but stopped alone is no fault: many services start on a trigger and stop themselves when done.
	const failed = startMode === "Auto" && state === "stopped" && exitCode !== null && !CLEAN_EXIT_CODES.has(exitCode);
	if (failed) state = "failed";
	const platformOwn = isPlatformOwnService(name);
	const specific = integer(row.SpecificExitCode);
	return {
		name,
		description: text(row.DisplayName),
		state,
		startup,
		delayed: startup === "boot" && row.Delayed === true,
		since: state === "running" && typeof row.Since === "string" && !Number.isNaN(Date.parse(row.Since)) ? new Date(row.Since).toISOString() : null,
		attention: failed ? "exit_code" : null,
		exitCode: failed ? exitCode : null,
		result: failed && specific ? `service-specific:${specific}` : null,
		platformOwn,
		actions: actionsFor({
			state, platformOwn,
			startable: startup !== "disabled",
			toggle: startMode === "Auto" ? "disable" : startMode === "Manual" || startMode === "Disabled" ? "enable" : null,
		}),
	};
}

/** The list program's JSON: an array, or one object when PowerShell had a single service to write. */
export function parseWindowsServices(output: string): ManagedService[] | null {
	const start = output.search(/[[{]/);
	if (start < 0) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(output.slice(start));
	} catch {
		return null;
	}
	const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : null;
	if (!rows) return null;
	return rows.flatMap((row) => (row && typeof row === "object" ? [serviceOf(row as Row)].filter((service): service is ManagedService => service !== null) : []));
}
