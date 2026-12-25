/**
 * The PowerShell that reads an account of a Windows server and the line that lifts its lock; the Agent runs both.
 * Pure: the texts and the parser of the answer.
 */
import { isRecord } from "@/lib/type-guards";
import type { WindowsAccountState } from "./windows-account-types";

/**
 * A name that travels inside a PowerShell text, an ADSI path and an event filter: none of their quotes, separators,
 * wildcards or variables. Windows forbids most of these in a name; the rare one with an apostrophe is not asked about.
 */
const ACCOUNT_NAME = /^[\p{L}\p{N} _.()#!~&^%-]{1,64}$/u;

/** The server's own account a desktop signs in with, or null when it is a domain's, an e-mail address or unusual. */
export function localWindowsAccount(username: string, domain: string | null | undefined): string | null {
  const [, prefix = "", name = ""] = /^(?:([^\\]*)\\)?(.*)$/.exec(username.trim()) ?? [];
  const from = prefix.trim() || domain?.trim() || "";
  return (from === "" || from === ".") && ACCOUNT_NAME.test(name) && !/^[. ]+$/.test(name) ? name : null;
}

/** How many sources of wrong passwords are named. */
const SOURCES = 5;

/**
 * The account as Windows keeps it (ADSI's WinNT provider: `AutoUnlockInterval` is the policy's lock duration), the
 * moment it was last locked (event 4740) and the wrong passwords of the last hour (event 4625, C000006A: the account
 * exists and the password was wrong; those are what a lock counts). A sign-in on the server itself names its program,
 * one over the network its address. A log that cannot be read leaves both out.
 */
export function windowsAccountScript(account: string): string {
  const names = [...new Set([account, account.toLowerCase(), account.toUpperCase()])].map((name) => `Data[@Name='TargetUserName']='${name}'`).join(" or ");
  return String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$user = [ADSI]('WinNT://' + $env:COMPUTERNAME + '/${account},user')
$flags = [int]$user.UserFlags.Value
$until = $null
try { $until = $user.InvokeGet('AccountExpirationDate') } catch {}
$lockedAt = $null
$from = @{}
try {
  Get-WinEvent -LogName Security -MaxEvents 300 -FilterXPath "*[System[(EventID=4625 or EventID=4740) and TimeCreated[timediff(@SystemTime) <= 3600000]] and EventData[${names}]]" | ForEach-Object {
    if ($_.Id -eq 4740) { if (-not $lockedAt) { $lockedAt = $_.TimeCreated } }
    else {
      $said = @{}
      ([xml]$_.ToXml()).Event.EventData.Data | ForEach-Object { $said[$_.Name] = [string]$_.'#text' }
      if ($said.SubStatus -eq '0xc000006a') {
        $address = $said.IpAddress.Trim('-', ' ')
        $source = if ($address) { 'address|' + $address } else { 'program|' + [IO.Path]::GetFileName($said.ProcessName) }
        $from[$source] = 1 + $from[$source]
      }
    }
  }
} catch {}
$row = [pscustomobject]@{
  Locked = [bool]$user.InvokeGet('IsAccountLocked'); Disabled = [bool]($flags -band 2)
  Expired = [bool]($until -and $until -lt (Get-Date)); PasswordExpired = $user.PasswordExpired.Value -eq 1
  LockSeconds = [int]$user.AutoUnlockInterval.Value
  LockedFor = if ($lockedAt) { [int]((Get-Date) - $lockedAt).TotalSeconds } else { $null }
  From = @($from.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First ${SOURCES} | ForEach-Object { [pscustomobject]@{ Source = $_.Key; Count = $_.Value } })
}
[regex]::Replace((ConvertTo-Json -InputObject $row -Compress -Depth 4), '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })`;
}

/** Lifts a lock and nothing else: \`net user … /active:yes\` would also enable an account somebody disabled. */
export function windowsUnlockLine(account: string): string {
  return `$user = [ADSI]('WinNT://' + $env:COMPUTERNAME + '/${account},user'); $user.InvokeSet('IsAccountLocked', $false); $user.SetInfo()`;
}

const integer = (value: unknown) => (typeof value === "number" && Number.isInteger(value) ? value : null);

export function parseWindowsAccount(output: string): Pick<WindowsAccountState, "state" | "unlocksInSeconds" | "failures"> | null {
  const start = output.indexOf("{");
  if (start < 0) return null;
  let row: unknown;
  try { row = JSON.parse(output.slice(start)); } catch { return null; }
  if (!isRecord(row) || typeof row.Locked !== "boolean") return null;
  const lockSeconds = integer(row.LockSeconds), lockedFor = integer(row.LockedFor);
  return {
    state: row.Disabled === true ? "disabled" : row.Expired === true ? "expired" : row.Locked ? "locked" : row.PasswordExpired === true ? "passwordExpired" : "usable",
    // -1: only an administrator lifts it. Without the moment it was locked, the whole duration is the longest it can take.
    unlocksInSeconds: row.Locked && lockSeconds !== null && lockSeconds > 0 ? Math.max(0, lockSeconds - (lockedFor ?? 0)) : null,
    failures: (Array.isArray(row.From) ? row.From : []).flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.Source !== "string") return [];
      const [, kind, from] = /^(program|address)\|(.+)$/.exec(entry.Source) ?? [];
      const count = integer(entry.Count);
      return from && count ? [{ from: from.slice(0, 80), local: kind === "program", count }] : [];
    }),
  };
}
