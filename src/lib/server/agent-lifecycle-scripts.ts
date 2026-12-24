import { randomUUID } from "node:crypto";
import { shellQuote } from "@/lib/shell-quote";
import { AGENT_SSH_CLEANUP_SCRIPT } from "./agent/host-scripts";
import { SCRIPT_AGENT_CREDENTIAL_FILE } from "./agent/powershell";

/** Seconds a fallback lock may stay without a holder pid before it counts as abandoned. */
export const LINUX_LOCK_UNOWNED_SECONDS = 10;
/** Seconds the fallback lock is waited for at most: an unattended run never waits forever. */
export const LINUX_LOCK_WAIT_SECONDS = 300;

/**
 * The lock is outside the installation directory so replacing it cannot split the lock. flock(1) takes the
 * same flock(2) lock as earlier releases; a host without util-linux falls back to an atomic directory whose
 * holder pid lets a later run clear it after a crash. A holder writes its pid right after creating the
 * directory, so one that stays without a pid was abandoned by a holder that crashed in between. Neither lock
 * needs a script interpreter on the host.
 */
export function withLinuxAgentInstallLock(script: string) {
  const run = `/bin/sh -c ${shellQuote(script)}`;
  return [
    "lock=/run/vcontrolhub-agent-lifecycle.lock",
    `if command -v flock >/dev/null 2>&1; then exec flock "$lock" ${run}; fi`,
    `unowned=0 waited=0 unowned_limit=${LINUX_LOCK_UNOWNED_SECONDS} wait_limit=${LINUX_LOCK_WAIT_SECONDS}`,
    'until mkdir "$lock.d" 2>/dev/null; do',
    '  holder=$(cat "$lock.d/pid" 2>/dev/null) || holder=',
    '  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then unowned=0',
    '  elif [ -n "$holder" ] || [ "$unowned" -ge "$unowned_limit" ]; then rm -rf "$lock.d"; unowned=0',
    "  else unowned=$((unowned + 1)); fi",
    "  waited=$((waited + 1))",
    '  [ "$waited" -le "$wait_limit" ] || { echo "Another Agent installation or removal is in progress" >&2; exit 1; }',
    "  sleep 1",
    "done",
    'echo $$ > "$lock.d/pid"',
    `trap 'rm -rf "$lock.d"' EXIT`,
    run,
  ].join("\n");
}

/** The native Agent identifies itself by the SHA-256 of its control token, read without a JSON interpreter. */
const CONTROL_TOKEN = 's/.*"token"[[:space:]]*:[[:space:]]*"\\(vca_[A-Za-z0-9_-]*\\)".*/\\1/p';

export function withWindowsAgentInstallLock(script: string) {
  return [
    "$mutex = [Threading.Mutex]::new($false, 'Global\\VControlHubAgentLifecycle')",
    "$held = $false",
    "try {",
    "  try { $held = $mutex.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $held = $true }",
    "  if (-not $held) { throw 'Another Agent installation or removal is in progress' }",
    script,
    "} finally {",
    "  if ($held) { $mutex.ReleaseMutex() }",
    "  $mutex.Dispose()",
    "}",
  ].join("\n");
}

// A handover leaves the older script's stamp behind. Verify the active generation
// and refuse a newer installation of either generation before removing both.
export function guardedLinuxAgentRemoval(identity: string | null, cleanup: string, unified = false) {
  return withLinuxAgentInstallLock([
    'stamp=/opt/vcontrolhub-agent/install-id',
    'config=/etc/vcontrolhub/agent.json',
    `expected=${shellQuote(identity ?? "unregistered")}`,
    ...(unified ? [
      `installed=$(sed -n ${shellQuote(CONTROL_TOKEN)} "$config" | head -n 1)`,
      '[ -n "$installed" ] || exit 1',
      'if command -v sha256sum >/dev/null 2>&1; then installed=$(printf %s "$installed" | sha256sum) || exit 1',
      'else installed=$(printf %s "$installed" | openssl dgst -sha256 -r) || exit 1; fi',
      'installed=${installed%% *}',
      '[ "$installed" = "$expected" ] && [ ! "$stamp" -nt "$config" ] || exit 1',
    ] : [
      // compat(remove by 2027-06-30): legacy script agent sunset
      'if [ -e "$stamp" ]; then installed=$(cat "$stamp") || exit 1; [ "$installed" = "$expected" ] || exit 1; fi',
      'if [ -e "$config" ] && [ ! "$stamp" -nt "$config" ]; then exit 1; fi',
    ]),
    cleanup,
  ].join("\n"));
}

export function linuxAgentSelfRemoval(identity: string, unified = false) {
  // An independent transient unit survives stopping the Agent's own cgroup.
  const script = guardedLinuxAgentRemoval(identity, AGENT_SSH_CLEANUP_SCRIPT, unified);
  return `systemd-run --quiet --on-active=3s /bin/sh -c ${shellQuote(script)}`;
}

/** A PowerShell single-quoted literal: nothing inside it is expanded. */
export function powershellLiteral(value: string) {
  return "'" + value.replaceAll("'", "''") + "'";
}

const WINDOWS_AGENT_PATHS = [
  "$dir = Join-Path $env:ProgramData 'VControlHub'",
  "$stamp = Join-Path $dir 'install-id'",
  "$native = Join-Path $env:ProgramFiles 'VControlHub'",
  "$config = Join-Path $native 'agent.json'",
];

/**
 * Stops and unregisters every task of either Agent generation, waiting until each one stopped so its program can be
 * removed, then removes their programs and files. The native Agent's state directory stays: its ACL admits SYSTEM
 * only, and a new credential gets a store of its own in it.
 */
function windowsAgentRemovalSteps(taskName: string) {
  return [
    // compat(remove by 2027-06-30): vch-agent-recover, vch-agent-update and vch-agent-update.exe are of a former update channel.
    `foreach ($name in @('vch-agent-recover','vch-agent-update','VControlHub-Agent-Update','vch-agent','VControlHub-Agent',${powershellLiteral(taskName)})) {`,
    "  if (Get-ScheduledTask -TaskName $name -TaskPath '\\' -ErrorAction SilentlyContinue) {",
    "    Stop-ScheduledTask -TaskName $name -TaskPath '\\'",
    "    for ($i = 0; $i -lt 20 -and (Get-ScheduledTask -TaskName $name -TaskPath '\\').State -eq 'Running'; $i++) { Start-Sleep -Milliseconds 500 }",
    "    Unregister-ScheduledTask -TaskName $name -TaskPath '\\' -Confirm:$false",
    "  }",
    "}",
    // vch-agent.exe.prev is the build an update keeps until the new one runs.
    `foreach ($path in @($stamp, "$dir\\agent.ps1", "$dir\\${SCRIPT_AGENT_CREDENTIAL_FILE}", $config, "$native\\vch-agent.exe", "$native\\vch-agent.exe.prev", "$native\\vch-agent-update.exe")) {`,
    "  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }",
    "}",
    "if ((Test-Path -LiteralPath $dir) -and !(Get-ChildItem -LiteralPath $dir -Force)) { Remove-Item -LiteralPath $dir }",
  ];
}

/** For an installer that holds the lifecycle lock and the active credential: whatever is installed is its to replace. */
export function removeWindowsAgent(taskName: string) {
  return [...WINDOWS_AGENT_PATHS, ...windowsAgentRemovalSteps(taskName)];
}

export function windowsAgentSelfRemoval(taskName: string, identity: string, unified = false) {
  // Digest and task name are generated by the Hub.
  const cleanup = withWindowsAgentInstallLock([
    "$ErrorActionPreference = 'Stop'",
    ...WINDOWS_AGENT_PATHS,
    "$old = Get-Item -LiteralPath $stamp -ErrorAction SilentlyContinue",
    "$new = Get-Item -LiteralPath $config -ErrorAction SilentlyContinue",
    ...(unified ? [
      "if (!$new -or ($old -and $old.LastWriteTimeUtc -gt $new.LastWriteTimeUtc)) { return }",
      "$token = (Get-Content -Raw -LiteralPath $config | ConvertFrom-Json).control.token",
      "$hash = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($token))",
      `if ([BitConverter]::ToString($hash).Replace('-', '') -ne ${powershellLiteral(identity)}) { return }`,
    ] : [
      // compat(remove by 2027-06-30): legacy script agent sunset
      `if ($old -and (Get-Content -LiteralPath $stamp -Raw).Trim() -ne ${powershellLiteral(identity)}) { return }`,
      "if ($new -and (!$old -or $new.LastWriteTimeUtc -ge $old.LastWriteTimeUtc)) { return }",
    ]),
    ...windowsAgentRemovalSteps(taskName),
    // The cleanup task runs as SYSTEM, the one account the state directory admits.
    "if (Test-Path -LiteralPath ($config + '.state')) { Remove-Item -LiteralPath ($config + '.state') -Force -Recurse }",
  ].join("\n"));
  const helper = "VCH-Cleanup-" + randomUUID();
  const unregister = unified ? `Unregister-ScheduledTask -TaskName '${helper}' -Confirm:$false\n` : "";
  const child = Buffer.from(unregister + "Start-Sleep -Seconds 3\n" + cleanup, "utf16le").toString("base64");
  if (unified) {
    // The native command's Windows job object terminates all its descendants.
    // Only the started helper can safely unregister its own one-shot task.
    return `powershell -NoProfile -Command "$ErrorActionPreference='Stop'; $name='${helper}'; $action=New-ScheduledTaskAction -Execute powershell.exe -Argument '-NoProfile -NonInteractive -EncodedCommand ${child}'; Register-ScheduledTask -TaskName $name -Action $action -User SYSTEM -RunLevel Highest | Out-Null; Start-ScheduledTask -TaskName $name"`;
  }
  return `powershell -NoProfile -Command "Start-Process -WindowStyle Hidden powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${child}'"`;
}
