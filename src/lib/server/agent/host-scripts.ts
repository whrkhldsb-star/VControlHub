import { shellQuote } from "@/lib/shell-quote";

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

/**
 * Removal over SSH, for when the Agent cannot remove itself: synchronous (the
 * Agent is not the one running it), so the exit code says whether it worked.
 */
export const AGENT_SSH_CLEANUP_SCRIPT = [
  "set -e",
  "if [ -e /etc/systemd/system/vcontrolhub-agent.service ] || systemctl is-active --quiet vcontrolhub-agent.service; then systemctl disable --now vcontrolhub-agent.service; fi",
  "rm -f /etc/systemd/system/vcontrolhub-agent.service",
  "rm -rf /opt/vcontrolhub-agent",
  "systemctl daemon-reload",
].join("\n");

/**
 * .NET before 4.7 (Windows Server 2016) offers only TLS 1.0/1.1 by default,
 * which the hub's edge refuses. Adds TLS 1.2 there; SystemDefault (0) on newer
 * systems is left alone so they keep TLS 1.3.
 */
export const POWERSHELL_ENABLE_TLS12 = "$tlsProtocols = [int][Net.ServicePointManager]::SecurityProtocol; if ($tlsProtocols -ne 0) { [Net.ServicePointManager]::SecurityProtocol = $tlsProtocols -bor 3072 }";

/** `script` as root: directly for a root login, else through passwordless sudo (cloud images log in as ubuntu, opc, ec2-user…). */
export function asRoot(script: string) {
  const quoted = shellQuote(script);
  return `if [ "$(id -u)" -eq 0 ]; then sh -c ${quoted}; elif command -v sudo >/dev/null 2>&1; then sudo -n sh -c ${quoted}; else echo "The Agent needs a root login or passwordless sudo" >&2; exit 1; fi`;
}
