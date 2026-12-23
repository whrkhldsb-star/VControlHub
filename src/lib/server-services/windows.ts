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

/** The newest entries of the Service Control Manager that name the service, and of the Application log it writes. */
export function windowsLogScript(name: string): string {
	return String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$name = ${literal(name)}
$display = (Get-Service -Name $name).DisplayName
function Show($events) { foreach ($e in @($events)) { if ($e) { '{0:yyyy-MM-dd HH:mm:ss} {1} {2}' -f $e.TimeCreated, $e.LevelDisplayName, (($e.Message -split '\r?\n')[0]) } } }
# The display name in an entry is in the system's language; the service name is in its data, as UTF-16 "name/4".
function Names($e) { $e.Properties.Count -gt 0 -and ($e.Properties[0].Value -eq $display -or ($e.Properties.Count -gt 2 -and $e.Properties[2].Value -is [byte[]] -and ([Text.Encoding]::Unicode.GetString($e.Properties[2].Value) -split '/')[0] -eq $name)) }
'== System / Service Control Manager =='
Show (Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Service Control Manager' } -MaxEvents 2000 -ErrorAction SilentlyContinue | Where-Object { Names $_ } | Select-Object -First 50)
'== Application / ' + $name + ' =='
# A service that registered no event source of its own name has no entries there: Windows answers that with an error.
try { Show (Get-WinEvent -FilterHashtable @{ LogName = 'Application'; ProviderName = $name } -MaxEvents 50 -ErrorAction Stop) } catch {}`;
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
