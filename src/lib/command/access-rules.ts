/** Commands that cut off the way in: remote access, the network or this platform's own services. */
import { anyOf, anyStatement, inOrder, inStatement, operandsOf, program, word, type CommandTest } from "./command-text";

/** Stopping, disabling or removing one of these services or scheduled tasks. */
export function stopsService(names: string): CommandTest {
  const service = new RegExp(String.raw`(?:^|[\s\\/,:=])(?:${names})(?:\.service|\.socket)?(?=[\s,]|$)`, "i");
  const manager = program("systemctl|service|rc-service|net1?|sc|schtasks|Set-Service|ansible");
  const stops = word("stop|(?:state=)?stopped|disabled?|mask|kill|delete|/(?:end|delete|disable)", "i");
  // Windows' words for "not with the system": the next restart leaves the host without it, as `systemctl disable` does.
  const notAtBoot = /\s-StartupType[\s:]+Manual\b|\bstart=\s*demand\b/i;
  const cmdlet = program("(?:Stop|Remove)-Service|(?:Stop|Disable|Unregister)-ScheduledTask");
  // `Get-Service sshd | Stop-Service` names it one stage earlier.
  return ({ pipelines }) => pipelines.some((pipeline) =>
    service.test(pipeline) && (cmdlet.test(pipeline) || ((stops.test(pipeline) || notAtBoot.test(pipeline)) && (manager.test(pipeline) || pipeline.includes("/init.d/")))));
}

/** What keeps a host reachable and managed: its remote access, its network and this platform's own services. */
const ACCESS_SERVICES = [
  "sshd?|dropbear|networking|network|NetworkManager|systemd-networkd|TermService|WinRM",
  String.raw`(?:vcontrolhub|vch-(?:agent|files))[\w@-]*`,
  // The bus names systemd knows the two network services by.
  String.raw`dbus-org\.freedesktop\.(?:network1|NetworkManager)`,
  // Windows takes a display name for the name, with `net stop` and with `-Name`, and a wildcard for either.
  String.raw`Remote Desktop Services|OpenSSH SSH Server|Windows (?:Remote Management|远程管理) ?\(WS-Management\)`,
  String.raw`\*?(?:sshd?|OpenSSH[\w ]*|Term\w*|WinRM|Remote Desktop[\w ]*)\*`,
].join("|");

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

/** What narrows a firewall cmdlet to some of the rules; a direction or a profile still leaves most of them. */
const CHOOSES_RULES = /\s-(?:Name|DisplayName|DisplayGroup|Group|ID|InputObject|Associated\w+)\b|\|\s*(?:Where(?:-Object)?|\?)\s|\bGet-NetFirewall\w+Filter\b|NetFirewallRule\s+(?![-|)}])\S/i;
const NAMES_PORT_OR_PROGRAM = /\b(?:localport|remoteport|program|service|remoteip)=/i;

/** Removes or switches off every rule Windows has: nothing of what was let in comes back by itself. */
export const changesEveryFirewallRule: CommandTest = ({ pipelines, statements }) =>
  pipelines.some((pipeline) => /\b(?:Remove|Disable)-NetFirewallRule\b/i.test(pipeline) && !CHOOSES_RULES.test(pipeline) &&
    // What a variable hands on was chosen before.
    (!pipeline.includes("|") || /\bGet-NetFirewallRule\b/i.test(pipeline))) ||
  statements.some((statement) => /\bfirewall\s+delete\s+rule\s+(?:name=)?all\b/i.test(statement) && !NAMES_PORT_OR_PROGRAM.test(statement));

/** Turned on, ufw refuses what no rule lets in. The command that lets SSH in first is the safe way to do it. */
const turnsOnFirewall: CommandTest = ({ text, statements }) =>
  statements.some(inOrder(program("ufw"), word("enable"))) && !/\bufw\s+(?:allow|limit)\s[^\n]{0,80}?\b(?:22|ssh|OpenSSH)\b/i.test(text);

const REMOVES_MEMBER = program("Remove-LocalGroupMember");
/** The account the platform and most administrators sign in with: locked, renamed, or given another password. */
const changesMainAccount = anyOf(
  inStatement(program("passwd|usermod|chage|chsh"), /\s(?:-l|-L|--lock|-d|--delete|-e|-E|--expiredate|-p|--password|\S*\/(?:nologin|false))(?=\s)/, word("root")),
  // The lists of accounts edited in place: one wrong line and nobody signs in.
  inStatement(program("sed|perl"), word("-[a-z]*i\\S*|--in-place\\S*"), /\s\/etc\/(?:passwd|shadow|group|gshadow|sudoers)(?=\s|$)/),
  inStatement(program("passwd"), /^\s+root(?=\s|$)/),
  ({ pipelines }) => pipelines.some((pipeline) => /(?:^|\s)root:[^|]*\|[^|]*\bchpasswd\b|\bchpasswd\b[^|]*<<<?\s*root:/.test(pipeline)),
  inStatement(program("net1?"), word("user", "i"), /\sAdministrator\s+(?!\/active:yes)\S/i),
  inStatement(program("Disable-LocalUser"), word("Administrator", "i")),
  inStatement(program("Set-LocalUser"), word("Administrator", "i"), word("-Password", "i")),
  inStatement(program("Rename-LocalUser"), word("Administrator", "i")),
  inStatement(program("wmic"), word("useraccount", "i"), /\bAdministrator\b/i, /\bdisabled=true\b/i),
  // Out of its group it signs in and may do nothing.
  inStatement(program("net1?"), word("localgroup", "i"), word("Administrators", "i"), word("Administrator", "i"), word("/delete", "i")),
  anyStatement((statement) => REMOVES_MEMBER.test(statement) && word("Administrators", "i").test(statement) && word("Administrator", "i").test(statement)),
);

/** Windows stops when one of these ends, and the host is out of reach without the Agent. */
const HOLDS_HOST = /(?:^|[\s,=])(?:svchost|csrss|lsass|wininit|winlogon|services|smss|vch-agent)(?:\.exe)?(?=[\s,]|$)/i;
const ENDS_PROCESSES = program("taskkill|Stop-Process|spps");
const endsHostProcesses = anyOf(
  // `Get-Process vch-agent | Stop-Process` names it one stage earlier.
  ({ pipelines }) => pipelines.some((pipeline) => ENDS_PROCESSES.test(pipeline) && HOLDS_HOST.test(pipeline)),
  anyStatement((statement) => ENDS_PROCESSES.test(statement) && /\s(?:\/im\s+|-Name\s+|-ProcessName\s+)?\*(?=[\s,]|$)/i.test(statement) && !/\s\/fi\s/i.test(statement)),
  // A bare list handed on is every process there is.
  ({ pipelines }) => pipelines.some((pipeline) => /\b(?:Get-Process|gps)(?:\s+\*)?\s*\|\s*(?:(?:Stop-Process|spps|kill)\b|(?:ForEach-Object|%)\s*\{[^}|]{0,80}?(?:\bStop-Process\b|\.Kill\())/i.test(pipeline)),
  inStatement(program("pkill|killall"), word("sshd|vch-agent")),
  inStatement(program("kill"), /\b(?:pidof|pgrep)\s+(?:-\S+\s+)*(?:sshd|vch-agent)\b/),
  // Every process there is.
  inStatement(program("kill"), /^\s+(?:-\S+\s+)+-1(?=\s|$)/),
);

const ipOperands = operandsOf(program("ip"));
/** `ip` takes every word it knows by its first letters: `ip a f dev eth0` empties an interface like `ip addr flush`. */
const cutsLink = (statement: string) => {
  const [object = "", action = "", ...rest] = (ipOperands(statement) ?? []).filter((entry) => entry && !entry.startsWith("-"));
  // The caches of neighbours and routes fill up again.
  if ("neighbour".startsWith(object) || "neighbor".startsWith(object) || rest[0] === "cache") return false;
  return (action !== "" && ["delete", "flush"].some((full) => full.startsWith(action))) || action === "down" || rest.includes("down");
};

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
  endsHostProcesses,
  // Given back and not asked for again, the address is gone.
  ({ text }) => /\bipconfig(?:\.exe)?\s+\/release(?!6)/i.test(text) && !/\s\/renew/i.test(text),
  ({ text }) => /\bdhclient\s+(?:-\S+\s+)*-r\b(?![\s\S]*\bdhclient\b)/.test(text),
  anyStatement(cutsLink),
  inStatement(program("ifconfig"), word("down")),
  inStatement(program("route"), word("del|delete", "i")),
  inStatement(program("nmcli"), word("down|off|disconnect|delete")),
  inStatement(program("ifdown|Disable-(?:NetAdapter|PSRemoting)|Remove-Net(?:IPAddress|Route)")),
  inStatement(program("netsh"), /\binterface\b/i, /\bdisabled?\b/i),
  inStatement(program("netsh"), /\bint(?:erface)?\s+ip(?:v[46])?\s+reset\b/i),
  inStatement(program("ip6?tables[\\w-]*"), /\s(?:-P|--policy)\s+(?:INPUT|OUTPUT)\s+DROP\b/),
  inStatement(program("firewall-cmd"), word("--panic-on")),
);
