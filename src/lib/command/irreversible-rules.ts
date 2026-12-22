import { changesEveryFirewallRule, cutsAccess, stopsService } from "./access-rules";
import { anyOf, anyStatement, inStatement, program, word, type PatternRule } from "./command-text";
import { deletesManagedResource, destroysDatabase, removesEssentialPackage, removesVolumes } from "./data-loss-rules";
import { changesSystemDirectory, deletesDirectoryTree, deletesListing, deletesSystemDirectory } from "./deletion-rules";
import { evaluatesText, runsDecodedProgram, runsEncodedPowerShell, runsFetchedProgram } from "./unread-programs";

/** `virsh reboot vm1` restarts a guest, `mysqladmin shutdown` a service, and `shutdown -c` calls a restart off. */
const OTHER_POWER = /\b(?:virsh|qm|pct|lxc|incus|vagrant|multipass|VBoxManage|ipmitool|supervisorctl|rabbitmqctl|npm|pnpm|yarn|make|(?:mysql|mariadb-)admin|(?:redis|valkey|keydb)-cli)\b|\bshutdown\s+-c\b/i;

const BLOCK_DEVICE = String.raw`/dev/(?:[shv]d[a-z]|xvd[a-z]|nvme\d|mmcblk\d|dm-\d|md\d|loop\d|mapper/|disk/)`;
const REDIRECTS_TO_DEVICE = new RegExp(String.raw`>\|?\s*${BLOCK_DEVICE}`, "i");
const ENDS_IN_DEVICE = new RegExp(String.raw`\s${BLOCK_DEVICE}\S*(?=\s*(?:$|[<>]))`, "i");
const POWER = program("shutdown|reboot|halt|poweroff");
const PARTITION_EDITOR = program("s?fdisk|gdisk|parted");
/** The switch that lets a cmdlet restart the host once it is done: `Install-WindowsFeature … -Restart`. */
const RESTARTS_WHEN_DONE = word("-(?:Restart|(?:Auto|Force)(?:Reboot|Restart))|/forcerestart", "i");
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
      inStatement(program("mkfs(?:\\.[\\w-]+)?|mke2fs|mkntfs|wipefs|blkdiscard|cfdisk|sgdisk|(?:lv|vg|pv)remove|lvreduce")),
      anyStatement((statement) => PARTITION_EDITOR.test(statement) && !LISTS_PARTITIONS.test(statement)),
      inStatement(program("zpool|zfs"), word("destroy|labelclear")),
      inStatement(program("cryptsetup"), word("luksFormat|luksErase|erase", "i")),
      inStatement(program("nvme"), word("format|sanitize")),
      inStatement(program("hdparm"), /\s--security-erase/),
      inStatement(program("mdadm"), word("--zero-superblock")),
      inStatement(program("lvresize"), /\s(?:-L|--size)[\s=]*-/),
    ),
  },
  {
    reason: "critical.dd_raw_device",
    test: anyOf(
      inStatement(program("dd"), /\bof=\/dev\/(?!(?:null|zero|stdout|stderr)(?:\s|$)|shm\/)/i),
      ({ text }) => REDIRECTS_TO_DEVICE.test(text),
      inStatement(program("tee|cp|mkswap|shred"), ENDS_IN_DEVICE),
    ),
  },
  { reason: "critical.fork_bomb", test: ({ text }) => /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/.test(text) },
  {
    reason: "critical.host_power_control",
    test: anyOf(
      ({ statements, windows }) => !windows && statements.some((statement) => POWER.test(statement) && !OTHER_POWER.test(statement)),
      inStatement(program("shutdown"), /\s[-/][rspgh]\b/i),
      inStatement(program("init|telinit"), /^\s+[016](?=\s|$)/),
      inStatement(program("systemctl|loginctl"), word("reboot|soft-reboot|poweroff|halt|kexec|(?:rescue|emergency)(?:\\.target)?|suspend|hibernate|hybrid-sleep")),
      inStatement(program("kexec"), word("-e|--exec")),
      inStatement(program("(?:Stop|Restart)-Computer|psshutdown")),
      ({ text }) => /\bWin32_OperatingSystem\b[^\n]{0,80}?\.(?:Reboot|\w*Shutdown)\(/i.test(text),
      ({ pipelines }) => pipelines.some((pipeline) => /\bInvoke-(?:Cim|Wmi)Method\b/i.test(pipeline) && /\bWin32_OperatingSystem\b/i.test(pipeline) && word("Reboot|(?:Win32)?Shutdown", "i").test(pipeline)),
      inStatement(program("wmic"), word("os", "i"), word("reboot|(?:win32)?shutdown", "i")),
      ({ statements, windows }) => windows && statements.some((statement) => RESTARTS_WHEN_DONE.test(statement)),
      inStatement(program("UsoClient"), word("RestartDevice", "i")),
      ({ text }) => /\bSetSuspendState\b/i.test(text),
      ({ text }) => text.includes("/proc/sysrq-trigger"),
    ),
  },
  {
    reason: "critical.firewall_flush",
    test: anyOf(
      inStatement(program("ufw"), word("reset|disable")),
      inStatement(program("nft"), /\b(?:flush\s+ruleset|delete\s+(?:table|chain))\b/),
      inStatement(program("ip6?tables[\\w-]*"), word("-[FX]|--flush|--delete-chain")),
      stopsService("ufw|firewalld|nftables|iptables|mpssvc"),
      inStatement(program("netsh"), /firewall\s+reset\b|\bstate\s+off\b/i),
      changesEveryFirewallRule,
      inStatement(program("Set-NetFirewallProfile"), /-Enabled[\s:]+(?:\$?false|0)\b/i),
    ),
  },
  {
    reason: "critical.crontab_remove",
    test: anyOf(
      inStatement(program("crontab"), word("-[a-z]*r[a-z]*")),
      inStatement(program("crontab"), /^\s+\/dev\/null\b/),
      inStatement(program("rm|unlink"), /\s\/var\/spool\/cron\/\S/),
      inStatement(program("schtasks"), word("/delete", "i"), /\s\*(?=\s|$)/),
      ({ pipelines }) => pipelines.some((pipeline) => /^[^|]*\bGet-ScheduledTask\s*\|\s*Unregister-ScheduledTask\b/i.test(pipeline)),
    ),
  },
  { reason: "critical.destructive_sql", test: destroysDatabase },
  { reason: "critical.docker_prune_or_volume_rm", test: removesVolumes },
  { reason: "critical.remote_pipe_to_shell", test: runsFetchedProgram },
  { reason: "critical.encoded_pipe_to_shell", test: runsDecodedProgram },
  { reason: "critical.shell_eval", test: evaluatesText },
  {
    reason: "critical.windows_destructive",
    test: anyOf(
      inStatement(/(?:^|\s)format(?:\.com)?\s+[a-z]:/i),
      inStatement(program("diskpart|Format-Volume|Clear-Disk|Initialize-Disk|Remove-(?:Partition|VirtualDisk|StoragePool)|Reset-PhysicalDisk|sdelete(?:64)?")),
      inStatement(program("manage-bde"), word("-protectors", "i"), word("-delete", "i")),
      inStatement(program("bcdedit"), /^\s+(?!\/enum\b)\S/i),
      inStatement(program("vssadmin|wbadmin"), word("delete", "i")),
      inStatement(program("wmic"), /\bshadowcopy\b/i, word("delete", "i")),
      ({ text }) => /\bWin32_ShadowCopy\b/i.test(text) && /\.Delete\(|\bRemove-(?:CimInstance|WmiObject)\b/i.test(text),
      inStatement(program("cipher"), /\s\/w\b/i),
    ),
  },
  { reason: "critical.windows_encoded_command", test: runsEncodedPowerShell },
];

/** Losing a directory tree, an account, the way in or everything a cluster runs: needs a person, in every mode but Full auto. */
export const IRREVERSIBLE_RULES: readonly PatternRule[] = [
  {
    reason: "high.recursive_deletion",
    test: anyOf(
      deletesDirectoryTree,
      deletesListing,
      inStatement(program("btrfs"), /\bsubvolume\s+delete\b/),
      inStatement(program("rclone"), word("purge|delete")),
      inStatement(program("aws|gsutil|mc|s3cmd"), word("rb")),
    ),
  },
  { reason: "high.system_directory_change", test: changesSystemDirectory },
  // Fed with new lines alone, `crontab -` drops the ones there were.
  { reason: "high.crontab_remove", test: ({ text, pipelines }) => !/\bcrontab\s[^|\n]{0,40}?-l\b/.test(text) && pipelines.some((pipeline) => /\|\s*(?:sudo\s+)?crontab\s+(?:-u\s+\S+\s+)?-(?=\s|$)/.test(pipeline)) },
  {
    reason: "high.account_deletion",
    test: anyOf(
      inStatement(program("(?:user|group)del|del(?:user|group)|Remove-(?:LocalUser|Mailbox|AD\\w+)|Uninstall-ADDSDomainController|dsrm")),
      inStatement(program("net1?"), word("user", "i"), word("/delete", "i")),
      ({ text }) => /\bDROP\s+(?:USER|ROLE|LOGIN)\b/i.test(text),
      inStatement(program("ansible"), /\s-m\s+(?:\S+\.)?user\s/, /\bstate=absent\b/),
    ),
  },
  { reason: "high.access_cut", test: cutsAccess },
  { reason: "high.infrastructure_deletion", test: deletesManagedResource },
  { reason: "high.essential_package_removal", test: removesEssentialPackage },
];
