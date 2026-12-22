import { anyOf, anyStatement, inOrder, inStatement, operandsOf, program, word, type CommandTest, type CommandText, type PatternRule } from "./command-text";

const SYSTEM_DIRECTORIES =
  /^(?:\/|~|\$\{?HOME\}?|\/(?:etc|usr|var|bin|sbin|lib|lib64|boot|root|home|opt|srv|sys|proc|dev)|[a-z]:|(?:[a-z]:|%SystemDrive%|\$env:SystemDrive)\/(?:windows|users|program|programdata)|%(?:SystemRoot|SystemDrive|windir)%|\$env:(?:SystemRoot|SystemDrive|windir))$/i;

/** A directory the system or every user's files live in, itself or everything in it: `/`, `/etc/*`, `~`, `C:\Windows`. */
function isSystemDirectory(operand: string): boolean {
  return SYSTEM_DIRECTORIES.test(operand.replace(/[\\/]+/g, "/").replace(/(?<=\/)\*$/, "").replace(/(?<=.)\/$/, ""));
}

// `git rm` keeps what it removes in the history.
const deletionOperands = operandsOf(/(?:^|[\s(!{=`\\/])(?:rm(?<!\bgit\s{1,8}rm)|rd|rmdir|del|erase|ri|Remove-Item)(?:\.exe)?(?=\s)/i);
/** `-rf`, `--recursive`, PowerShell's `-Recurse` and its short forms, cmd.exe's `/s`. */
const INTO_FOLDERS = /^(?:-[dfiv]*r[dfirv]*|-re[a-z]*(?::\$?true)?|--r[a-z]*|(?:\/[a-z])*\/s(?:\/[a-z])*)$/i;
const FORCED = /^(?:-[dfiv]*f[dfirv]*|--force)$/i;

const deletesSystemDirectory = anyStatement((statement) => {
  const operands = deletionOperands(statement);
  return operands !== null && operands.some((operand) => INTO_FOLDERS.test(operand) || FORCED.test(operand)) && operands.some(isSystemDirectory);
});

/** Below a temporary or cache directory, or build output itself or everything in it: whatever made it makes it again. */
function isDisposable(operand: string): boolean {
  const path = operand.replace(/[\\/]+/g, "/").replace(/(?<=.)\/$/, "");
  if (/(?:^|\/)\.\.(?:\/|$)/.test(path)) return false;
  return /^(?:\/(?:var\/)?tmp|\/var\/(?:cache|lib\/apt\/lists)|[a-z]:(?:\/windows)?\/temp|[a-z]:\/users\/[^/]+\/appdata\/local\/temp|%te?mp%|\$env:te?mp)\/./i.test(path) ||
    /^\$\{?\w*te?mp\w*\}?(?:\/|$)/i.test(path) ||
    /(?:^|\/)(?:(?:node_modules|__pycache__|\.cache)(?:\/.*)?|(?:dist|build|coverage|\.(?:next|turbo|pytest_cache|venv))(?:\/\*)?)$/.test(path);
}

/** Whether a deletion goes into folders and takes anything that is not made again. */
function deletesFolders(statement: string): boolean {
  const words = deletionOperands(statement);
  if (!words?.some((entry) => INTO_FOLDERS.test(entry))) return false;
  const targets = words.filter((entry, index) => !/^(?:-.*|(?:\/[a-z])+|\d?>.*)$/i.test(entry) && !/^-(?:ErrorAction|ea|Filter|Include|Exclude)$/i.test(words[index - 1] ?? ""));
  return targets.length === 0 || !targets.every(isDisposable);
}

/** Tests that pick some of what `find` walks. Without one, its action takes everything below the directory. */
const FIND_NARROWS = word("-(?:i?name|i?path|i?wholename|i?regex|i?lname|[acm](?:time|min)|newer\\w*|size|empty|user|group|perm|links|inum|nouser|nogroup)", "i");

const findDeletes = inOrder(program("find"), /\s-(?:delete|exec(?:dir)?\s+(?:\/\S*\/)?rm)(?=\s|$)/i);
const findOperands = operandsOf(program("find"));
const deletesRegistryKey = inOrder(program("reg"), word("delete", "i"));
const REGISTRY_VALUE = word("/v[ea]?", "i");

const listsFolders = inOrder(program("Get-ChildItem|gci|dir|ls"), word("-r(?:e\\w*)?", "i"));
const LISTING_NARROWS = /\s-(?:Filter|Include|Exclude)\b|\|\s*(?:Where(?:-Object)?\b|\?)/i;
/** `Get-ChildItem … -Recurse | Remove-Item`: PowerShell's `find … -delete`. */
const deletesListing: CommandTest = ({ pipelines }) => pipelines.some((pipeline) => {
  const [listing, ...stages] = pipeline.split("|");
  return listsFolders(listing!) && !LISTING_NARROWS.test(pipeline) && stages.some((stage) => deletionOperands(`${stage} `) !== null);
});

const deletesDirectoryTree = anyStatement((statement) =>
  deletesFolders(statement) ||
  (findDeletes(statement) && !FIND_NARROWS.test(statement) && !isDisposable(findOperands(statement)![0] ?? "")) ||
  /\b(?:rimraf|rmtree|rm_rf?)\b|\brm(?:Sync)?\([^)]{0,300}\brecursive\b|\bDirectory\]::Delete\(/i.test(statement) ||
  (deletesRegistryKey(statement) && !REGISTRY_VALUE.test(statement)));

/** Moving a system directory away, or changing the owner or mode of everything below it, leaves a host that no longer starts. */
const moveOperands = operandsOf(program("mv"));
const ownershipOperands = operandsOf(program("chmod|chown|chgrp|icacls|takeown"));
const changesSystemDirectory = anyStatement((statement) => {
  if (moveOperands(statement)?.slice(0, -1).some(isSystemDirectory)) return true;
  const operands = ownershipOperands(statement);
  return operands !== null && operands.some((operand) => /^(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive|\/[trTR])$/.test(operand)) && operands.some(isSystemDirectory);
});

/** `docker volume rm`, and the `-v` / `--volumes` of `rm`, `down` and `prune`. What follows `run` or `exec` is the container's. */
const containerWords = operandsOf(program("(?:docker|podman|nerdctl)(?:-compose)?"));
const removesVolumes = anyStatement((statement) => {
  const words = containerWords(statement) ?? [];
  const action = words.findIndex((entry) => /^(?:run|exec|volume|rm|down|prune)$/.test(entry));
  if (words[action] === "volume") return /^(?:rm|remove|prune)$/.test(words[action + 1] ?? "");
  return /^(?:rm|down|prune)$/.test(words[action] ?? "") && words.slice(action + 1).some((entry) => /^(?:-[a-z]*v[a-z]*|--volumes)$/.test(entry));
});

/** Stopping, disabling or removing one of these services or scheduled tasks. */
function stopsService(names: string): CommandTest {
  const service = new RegExp(String.raw`(?:^|[\s\\/,:=])(?:${names})(?:\.service|\.socket)?(?=[\s,]|$)`, "i");
  const manager = program("systemctl|service|rc-service|net1?|sc|schtasks|Set-Service");
  const stops = word("stop|stopped|disabled?|mask|kill|delete|/(?:end|delete|disable)", "i");
  const cmdlet = program("(?:Stop|Remove)-Service|(?:Stop|Disable|Unregister)-ScheduledTask");
  // `Get-Service sshd | Stop-Service` names it one stage earlier.
  return ({ pipelines }) => pipelines.some((pipeline) =>
    service.test(pipeline) && (cmdlet.test(pipeline) || (stops.test(pipeline) && (manager.test(pipeline) || pipeline.includes("/init.d/")))));
}

const FETCHES = /\b(?:curl|wget|fetch|irm|iwr|Invoke-RestMethod|Invoke-WebRequest|DownloadString|DownloadData)\b/i;
/** Runs the program text it is fed: any shell, and an interpreter given neither a script nor `-c`. */
const RUNS_INPUT =
  /^\s*(?:sudo\s+(?:-\S+\s+)*(?:[\w.-]+\s+)?)?(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:(?:ba|da|z|k|a)?sh\b|(?:python[\d.]*|node|perl|ruby|php)\s*-?\s*$)/i;
/** `sh -c "$(…)"`, `bash <(…)`, `. <(…)`: the output of what stands inside becomes the program. */
const RUNS_SUBSTITUTION = /(?:^|[\s(!{=`/])(?:(?:ba|da|z|k|a)?sh|python[\d.]*|node|perl|ruby|php|source|\.)\s+(?:-\S+\s+)*(?:\$\(|`|<\()/;

const DECODERS = [
  inOrder(/\bbase(?:32|64)\b/i, word("-[a-z]*d[a-z]*|--decode", "i")),
  inOrder(/\bxxd\b/, word("-[a-z]*r[a-z]*")),
  inOrder(/\bopenssl\b/, word("-d")),
];

function decodes(stage: string): boolean {
  const text = stage.replace(/[()`]/g, " ");
  return DECODERS.some((decoder) => decoder(text));
}

/** A shell or interpreter runs what `source` puts out, through a pipe or a substitution. */
function runsOutputOf(source: (text: string) => boolean): CommandTest {
  return ({ pipelines }) => pipelines.some((pipeline) => {
    const stages = pipeline.split("|");
    const from = stages.findIndex(source);
    if (from >= 0 && stages.slice(from + 1).some((stage) => RUNS_INPUT.test(stage))) return true;
    const substitution = RUNS_SUBSTITUTION.exec(pipeline);
    return substitution !== null && source(pipeline.slice(substitution.index));
  });
}

const INVOKES = program("iex|Invoke-Expression");
/** PowerShell's ways to run a string as a program. `iex` is a program of its own on Linux. */
function runsPowerShellText({ text, statements, windows }: CommandText): boolean {
  return (windows || /\b(?:powershell|pwsh)\b/i.test(text)) &&
    (/\bscriptblock\]::Create\b/i.test(text) || statements.some((statement) => INVOKES.test(statement)));
}

const SQL_CLIENT = /\b(?:psql|mysql|mariadb|sqlite3|sqlcmd|clickhouse-client|cockroach)\b/i;

const destroysDatabase = anyOf(
  ({ text }) => /\bDROP\s+(?:DATABASE|SCHEMA|TABLE)\b|\bTRUNCATE\s+TABLE\b|\bdropDatabase\s*\(/i.test(text),
  ({ text }) => SQL_CLIENT.test(text) && /\bTRUNCATE\s+\w/i.test(text),
  // Without a condition the statement reaches every row.
  ({ text }) => text.split(";").some((statement) => /\b(?:DELETE\s+FROM\s+\S|UPDATE\s+\S+\s+SET\s)/i.test(statement) && !/\bWHERE\b/i.test(statement)),
  ({ text }) => /\b(?:redis|valkey|keydb)-cli\b/i.test(text) && /\bFLUSH(?:ALL|DB)\b/i.test(text),
  inStatement(program("dropdb")),
  inStatement(program("(?:mysql|mariadb-)admin"), word("drop")),
);

/** `virsh reboot vm1` restarts a guest, `mysqladmin shutdown` a service, and `shutdown -c` calls a restart off. */
const OTHER_POWER = /\b(?:virsh|qm|pct|lxc|incus|vagrant|multipass|VBoxManage|ipmitool|supervisorctl|rabbitmqctl|npm|pnpm|yarn|make|(?:mysql|mariadb-)admin|(?:redis|valkey|keydb)-cli)\b|\bshutdown\s+-c\b/i;

/** `eval "$(ssh-agent -s)"` and its like only set the variables a known tool prints. */
const SETS_NO_ENVIRONMENT = /^\s+(?!\$\((?:ssh-agent|keychain|brew|rbenv|pyenv|nodenv|fnm|direnv|minikube|docker-machine|dircolors)\s)/;
const POWER = program("shutdown|reboot|halt|poweroff");
const PARTITION_EDITOR = program("s?fdisk|gdisk|parted");
/** `fdisk -l` and `parted -l` only list. */
const LISTS_PARTITIONS = word("-l|--list|-d|--dump");

/**
 * Losing a whole disk, host, database or firewall, and running code nobody can have read: denylisted. An AI never runs
 * them on its own, and approving one takes an explicit acknowledgement.
 */
export const CRITICAL_DENYLIST_RULES: readonly PatternRule[] = [
  { reason: "critical.destructive_rm_root", test: deletesSystemDirectory },
  {
    reason: "critical.disk_format_or_wipe",
    test: anyOf(
      inStatement(program("mkfs(?:\\.[\\w-]+)?|mke2fs|mkntfs|wipefs|shred|blkdiscard|cfdisk|sgdisk|(?:lv|vg|pv)remove|lvreduce")),
      anyStatement((statement) => PARTITION_EDITOR.test(statement) && !LISTS_PARTITIONS.test(statement)),
      inStatement(program("zpool|zfs"), word("destroy|labelclear")),
      inStatement(program("cryptsetup"), word("luksFormat|luksErase|erase", "i")),
      inStatement(program("nvme"), word("format|sanitize")),
      inStatement(program("mdadm"), word("--zero-superblock")),
    ),
  },
  {
    reason: "critical.dd_raw_device",
    test: anyOf(
      inStatement(program("dd"), /\bof=\/dev\/(?!(?:null|zero|stdout|stderr)(?:\s|$)|shm\/)/i),
      ({ text }) => />\|?\s*\/dev\/(?:[shv]d[a-z]|xvd[a-z]|nvme\d|mmcblk\d|dm-\d|md\d|loop\d|mapper\/|disk\/)/i.test(text),
    ),
  },
  { reason: "critical.fork_bomb", test: ({ text }) => /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/.test(text) },
  {
    reason: "critical.host_power_control",
    test: anyOf(
      ({ statements, windows }) => !windows && statements.some((statement) => POWER.test(statement) && !OTHER_POWER.test(statement)),
      inStatement(program("shutdown"), /\s[-/][rspgh]\b/i),
      inStatement(program("init|telinit"), /^\s+[016](?=\s|$)/),
      inStatement(program("systemctl"), word("reboot|soft-reboot|poweroff|halt|kexec|rescue|emergency|suspend|hibernate|hybrid-sleep")),
      inStatement(program("(?:Stop|Restart)-Computer")),
      ({ text }) => text.includes("/proc/sysrq-trigger"),
    ),
  },
  {
    reason: "critical.firewall_flush",
    test: anyOf(
      inStatement(program("ufw"), word("reset|disable")),
      inStatement(program("nft"), /\bflush\s+ruleset\b/),
      inStatement(program("ip6?tables[\\w-]*"), word("-[FX]|--flush|--delete-chain")),
      stopsService("ufw|firewalld|nftables|iptables|mpssvc"),
      inStatement(program("netsh"), /firewall\s+reset\b|\bstate\s+off\b/i),
      inStatement(program("Set-NetFirewallProfile"), /-Enabled[\s:]+(?:\$?false|0)\b/i),
    ),
  },
  { reason: "critical.crontab_remove", test: inStatement(program("crontab"), word("-[a-z]*r[a-z]*")) },
  { reason: "critical.destructive_sql", test: destroysDatabase },
  { reason: "critical.docker_prune_or_volume_rm", test: removesVolumes },
  {
    reason: "critical.remote_pipe_to_shell",
    test: anyOf(runsOutputOf((text) => FETCHES.test(text)), (command) => FETCHES.test(command.text) && runsPowerShellText(command)),
  },
  { reason: "critical.encoded_pipe_to_shell", test: runsOutputOf(decodes) },
  { reason: "critical.shell_eval", test: anyOf(inStatement(program("eval"), SETS_NO_ENVIRONMENT), runsPowerShellText) },
  {
    reason: "critical.windows_destructive",
    test: anyOf(
      inStatement(/(?:^|\s)format(?:\.com)?\s+[a-z]:/i),
      inStatement(program("diskpart|Format-Volume|Clear-Disk|Initialize-Disk|Remove-Partition|Reset-PhysicalDisk")),
      inStatement(program("bcdedit"), /^\s+(?!\/enum\b)\S/i),
      inStatement(program("vssadmin|wbadmin"), word("delete", "i")),
      inStatement(program("wmic"), /\bshadowcopy\b/i, word("delete", "i")),
      inStatement(program("cipher"), /\s\/w\b/i),
    ),
  },
  {
    reason: "critical.windows_encoded_command",
    test: anyOf(
      inStatement(program("powershell|pwsh"), word("-(?:e|ec|en|enc|enco[a-z]*)", "i")),
      (command) => /\bFromBase64String\b/i.test(command.text) && runsPowerShellText(command),
    ),
  },
];

/** What keeps a host reachable and managed: its remote access, its network and this platform's own services. */
const ACCESS_SERVICES = "sshd?|networking|network|NetworkManager|systemd-networkd|(?:vcontrolhub|vch-(?:agent|files))[\\w@-]*|TermService|WinRM";

/** Losing a directory tree, an account, the way in or everything a cluster runs: needs a person, in every mode but Full auto. */
export const IRREVERSIBLE_RULES: readonly PatternRule[] = [
  {
    reason: "high.recursive_deletion",
    test: anyOf(
      deletesDirectoryTree,
      deletesListing,
      inStatement(program("btrfs"), /\bsubvolume\s+delete\b/),
      inStatement(program("rclone"), word("purge|delete")),
      inStatement(program("aws"), word("rb")),
    ),
  },
  { reason: "high.system_directory_change", test: changesSystemDirectory },
  {
    reason: "high.account_deletion",
    test: anyOf(
      inStatement(program("(?:user|group)del|del(?:user|group)|Remove-(?:Local|AD)User")),
      inStatement(program("net1?"), word("user", "i"), word("/delete", "i")),
    ),
  },
  {
    reason: "high.access_cut",
    test: anyOf(
      stopsService(ACCESS_SERVICES),
      inStatement(program("ip"), word("down|flush|del|delete")),
      inStatement(program("ifconfig"), word("down")),
      inStatement(program("route"), word("del|delete", "i")),
      inStatement(program("nmcli"), word("down|off|disconnect|delete")),
      inStatement(program("ifdown|Disable-NetAdapter")),
      inStatement(program("netsh"), /\binterface\b/i, /\bdisabled?\b/i),
      inStatement(program("ip6?tables[\\w-]*"), /\s(?:-P|--policy)\s+(?:INPUT|OUTPUT)\s+DROP\b/),
      inStatement(program("firewall-cmd"), word("--panic-on")),
    ),
  },
  {
    reason: "high.infrastructure_deletion",
    test: anyOf(
      inStatement(program("terraform|tofu|terragrunt|pulumi"), word("-{0,2}destroy")),
      inStatement(program("qm|pct|lxc|incus|multipass|vagrant"), word("destroy|delete|purge")),
      inStatement(program("virsh"), word("undefine|vol-delete|pool-delete")),
      inStatement(program("kubeadm"), word("reset")),
      inStatement(program("aws"), word("terminate-instances|delete-\\S+")),
      inStatement(program("kubectl|oc"), word("delete"), /\s(?:ns|namespaces?|pvc?|persistentvolume(?:claim)?s?|crds?|customresourcedefinitions?|nodes?|statefulsets?|sts|--all(?:-namespaces)?)(?=[\s/]|$)/i),
    ),
  },
];
