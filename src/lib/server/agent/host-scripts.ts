import { shellQuote } from "@/lib/shell-quote";

/**
 * Removal over SSH, for when the Agent cannot remove itself: synchronous (the
 * Agent is not the one running it), so the exit code says whether it worked.
 */
export const CLEANUP_CONFIRMED = "VCH_AGENT_REMOVED";
export const AGENT_SSH_CLEANUP_SCRIPT = [
  "set -eu",
  // compat(remove by 2027-06-30): the recover and update units, vch-agent.prev and vch-agent-recovery are of a former update channel.
  "units='vch-agent-recover.service vch-agent-update.service vch-agent.service vcontrolhub-agent.service'",
  "for unit in $units; do",
  '  if [ -e "/etc/systemd/system/$unit" ] || systemctl is-active --quiet "$unit"; then',
  '    systemctl disable --now "$unit"',
  "  fi",
  '  rm -f -- "/etc/systemd/system/$unit"',
  "done",
  "rm -rf /opt/vcontrolhub-agent",
  "rm -f -- /etc/vcontrolhub/agent.json /usr/local/bin/vch-agent /usr/local/bin/vch-agent.prev /usr/local/bin/vch-agent-recovery",
  "rm -rf -- /var/lib/vch-agent",
  "systemctl daemon-reload",
  "for unit in $units; do",
  '  state=$(systemctl show "$unit" -p LoadState --value) || [ "$state" = not-found ]',
  '  [ "$state" = not-found ] || exit 1',
  "done",
  `echo ${CLEANUP_CONFIRMED}`,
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
