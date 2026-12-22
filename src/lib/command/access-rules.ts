/** Commands that cut off the way in: remote access, the network or this platform's own services. */
import { anyOf, anyStatement, inOrder, inStatement, program, word, type CommandTest } from "./command-text";

/** Stopping, disabling or removing one of these services or scheduled tasks. */
export function stopsService(names: string): CommandTest {
  const service = new RegExp(String.raw`(?:^|[\s\\/,:=])(?:${names})(?:\.service|\.socket)?(?=[\s,]|$)`, "i");
  const manager = program("systemctl|service|rc-service|net1?|sc|schtasks|Set-Service|ansible");
  const stops = word("stop|(?:state=)?stopped|disabled?|mask|kill|delete|/(?:end|delete|disable)", "i");
  const cmdlet = program("(?:Stop|Remove)-Service|(?:Stop|Disable|Unregister)-ScheduledTask");
  // `Get-Service sshd | Stop-Service` names it one stage earlier.
  return ({ pipelines }) => pipelines.some((pipeline) =>
    service.test(pipeline) && (cmdlet.test(pipeline) || (stops.test(pipeline) && (manager.test(pipeline) || pipeline.includes("/init.d/")))));
}

/** What keeps a host reachable and managed: its remote access, its network and this platform's own services. */
const ACCESS_SERVICES = "sshd?|networking|network|NetworkManager|systemd-networkd|(?:vcontrolhub|vch-(?:agent|files))[\\w@-]*|TermService|WinRM";

const WAYS_IN = /[\s=:,](?:22|3389|598[56]|ssh|OpenSSH[\w-]*|Remote\s?Desktop[\w-]*|WinRM)(?:\/tcp)?(?=[\s,]|$)/i;
/** A firewall refuses it, or no longer lets it through. */
const SHUTS = new RegExp(
  [
    String.raw`\bufw\s[^\n]{0,80}?(?:(?<!delete\s)\b(?:deny|reject)|\bdelete\s+(?:allow|limit))\s`,
    String.raw`\s-[AI]\s+INPUT\s[^\n]{0,200}?-j\s+(?:DROP|REJECT)\b`,
    String.raw`\s-D\s+INPUT\s[^\n]{0,200}?-j\s+ACCEPT\b`,
    String.raw`\bnft\s+(?:add|insert)\s+rule\s[^\n]{0,200}?\binput\s[^\n]{0,200}?\b(?:drop|reject)\b`,
    String.raw`\s--remove-(?:service|port)=`,
    String.raw`\bNew-NetFirewallRule\s[^\n]{0,400}?-Action\s+Block\b`,
    String.raw`\b(?:Disable|Remove)-NetFirewallRule\s|\bSet-NetFirewallRule\s[^\n]{0,400}?-Enabled\s+False\b`,
    String.raw`\badd\s+rule\s[^\n]{0,400}?\baction=block\b|\bset\s+rule\s[^\n]{0,400}?\benable=no\b|\bfirewall\s+delete\s+rule\s`,
  ].join("|"),
  "i",
);
/** Shutting out one address or network, or whoever knocks too often, is everyday work. */
const ONE_SOURCE = /\s(?:(?:-s|--source|from|saddr|-RemoteAddress)\s+|remoteip=)(?!(?:any|0\.0\.0\.0\/0|::\/0)\b)|\s-m\s+(?:recent|hashlimit|connlimit|geoip|set|iprange)\s/i;
const shutsWayIn = anyStatement((statement) => WAYS_IN.test(statement) && SHUTS.test(statement) && !ONE_SOURCE.test(statement));

/** Turned on, ufw refuses what no rule lets in. The command that lets SSH in first is the safe way to do it. */
const turnsOnFirewall: CommandTest = ({ text, statements }) =>
  statements.some(inOrder(program("ufw"), word("enable"))) && !/\bufw\s+(?:allow|limit)\s[^\n]{0,80}?\b(?:22|ssh|OpenSSH)\b/i.test(text);

/** The account the platform and most administrators sign in with: locked, or given another password. */
const changesMainAccount = anyOf(
  inStatement(program("passwd|usermod|chage|chsh"), /\s(?:-l|-L|--lock|-e|-E|--expiredate|-p|--password|\S*\/(?:nologin|false))(?=\s)/, word("root")),
  inStatement(program("passwd"), /^\s+root(?=\s|$)/),
  ({ pipelines }) => pipelines.some((pipeline) => /(?:^|\s)root:[^|]*\|[^|]*\bchpasswd\b|\bchpasswd\b[^|]*<<<?\s*root:/.test(pipeline)),
  inStatement(program("net1?"), word("user", "i"), /\sAdministrator\s+(?!\/active:yes)\S/i),
  inStatement(program("Disable-LocalUser"), word("Administrator", "i")),
  inStatement(program("Set-LocalUser"), word("Administrator", "i"), word("-Password", "i")),
);

const cutsLink = inOrder(program("ip"), word("down|flush|del|delete"));

export const cutsAccess: CommandTest = anyOf(
  stopsService(ACCESS_SERVICES),
  shutsWayIn,
  turnsOnFirewall,
  changesMainAccount,
  // With nothing let out, or nothing let in by default, the Agent loses the hub and everybody else the host.
  ({ text }) => /\bufw\s+default\s+(?:deny|reject)\s+outgoing\b|\bblockoutbound\b|\bblockinboundalways\b|-DefaultOutboundAction\s+Block\b|-AllowInboundRules\s+False\b|--set-default-zone=(?:drop|block)\b/i.test(text),
  // Without a port or an address the rule catches everything.
  inStatement(program("ip6?tables[\\w-]*"), /\s-[AI]\s+(?:INPUT|OUTPUT)\s+(?:\d+\s+)?(?:(?:-[io]\s+\S+|-p\s+(?!icmp)\S+)\s+){0,4}-j\s+(?:DROP|REJECT)\b/),
  inStatement(program("nft"), /\binput\s+(?:drop|reject)\b/),
  ({ text }) => /\bhook\s+input\b[^\n]{0,120}?\bpolicy\s+drop\b/.test(text),
  anyStatement((statement) => /\bNew-NetFirewallRule\s/i.test(statement) && /-Action\s+Block\b/i.test(statement) && !/-(?:LocalPort|RemotePort|RemoteAddress|Program|Service|Package|Protocol\s+ICMP\w*)\b/i.test(statement)),
  ({ text }) => /\bfDenyTSConnections\b[^\n]{0,80}?\s1(?=\s|$)/i.test(text),
  inStatement(program("pkill|killall"), word("sshd")),
  // Every process there is.
  inStatement(program("kill"), /^\s+(?:-\S+\s+)+-1(?=\s|$)/),
  // The caches of neighbours and routes fill up again.
  anyStatement((statement) => cutsLink(statement) && !/\sneigh\w*\s|\sflush\s+cache\b/.test(statement)),
  inStatement(program("ifconfig"), word("down")),
  inStatement(program("route"), word("del|delete", "i")),
  inStatement(program("nmcli"), word("down|off|disconnect|delete")),
  inStatement(program("ifdown|Disable-(?:NetAdapter|PSRemoting)|Remove-Net(?:IPAddress|Route)")),
  inStatement(program("netsh"), /\binterface\b/i, /\bdisabled?\b/i),
  inStatement(program("netsh"), /\bint(?:erface)?\s+ip(?:v[46])?\s+reset\b/i),
  inStatement(program("ip6?tables[\\w-]*"), /\s(?:-P|--policy)\s+(?:INPUT|OUTPUT)\s+DROP\b/),
  inStatement(program("firewall-cmd"), word("--panic-on")),
);
