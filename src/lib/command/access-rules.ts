/** Commands that cut off the way in: remote access, the network or this platform's own services. */
import { anyOf, inStatement, program, word, type CommandTest } from "./command-text";

/** Stopping, disabling or removing one of these services or scheduled tasks. */
export function stopsService(names: string): CommandTest {
  const service = new RegExp(String.raw`(?:^|[\s\\/,:=])(?:${names})(?:\.service|\.socket)?(?=[\s,]|$)`, "i");
  const manager = program("systemctl|service|rc-service|net1?|sc|schtasks|Set-Service");
  const stops = word("stop|stopped|disabled?|mask|kill|delete|/(?:end|delete|disable)", "i");
  const cmdlet = program("(?:Stop|Remove)-Service|(?:Stop|Disable|Unregister)-ScheduledTask");
  // `Get-Service sshd | Stop-Service` names it one stage earlier.
  return ({ pipelines }) => pipelines.some((pipeline) =>
    service.test(pipeline) && (cmdlet.test(pipeline) || (stops.test(pipeline) && (manager.test(pipeline) || pipeline.includes("/init.d/")))));
}

/** What keeps a host reachable and managed: its remote access, its network and this platform's own services. */
const ACCESS_SERVICES = "sshd?|networking|network|NetworkManager|systemd-networkd|(?:vcontrolhub|vch-(?:agent|files))[\\w@-]*|TermService|WinRM";

export const cutsAccess: CommandTest = anyOf(
  stopsService(ACCESS_SERVICES),
  inStatement(program("ip"), word("down|flush|del|delete")),
  inStatement(program("ifconfig"), word("down")),
  inStatement(program("route"), word("del|delete", "i")),
  inStatement(program("nmcli"), word("down|off|disconnect|delete")),
  inStatement(program("ifdown|Disable-NetAdapter")),
  inStatement(program("netsh"), /\binterface\b/i, /\bdisabled?\b/i),
  inStatement(program("ip6?tables[\\w-]*"), /\s(?:-P|--policy)\s+(?:INPUT|OUTPUT)\s+DROP\b/),
  inStatement(program("firewall-cmd"), word("--panic-on")),
);
