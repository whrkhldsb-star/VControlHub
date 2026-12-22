import { cutsAccess, stopsService } from "./access-rules";
import { anyOf, anyStatement, inStatement, program, word, type PatternRule } from "./command-text";
import { destroysDatabase, removesVolumes } from "./data-loss-rules";
import { changesSystemDirectory, deletesDirectoryTree, deletesListing, deletesSystemDirectory } from "./deletion-rules";
import { evaluatesText, runsDecodedProgram, runsEncodedPowerShell, runsFetchedProgram } from "./unread-programs";

/** `virsh reboot vm1` restarts a guest, `mysqladmin shutdown` a service, and `shutdown -c` calls a restart off. */
const OTHER_POWER = /\b(?:virsh|qm|pct|lxc|incus|vagrant|multipass|VBoxManage|ipmitool|supervisorctl|rabbitmqctl|npm|pnpm|yarn|make|(?:mysql|mariadb-)admin|(?:redis|valkey|keydb)-cli)\b|\bshutdown\s+-c\b/i;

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
  { reason: "critical.remote_pipe_to_shell", test: runsFetchedProgram },
  { reason: "critical.encoded_pipe_to_shell", test: runsDecodedProgram },
  { reason: "critical.shell_eval", test: evaluatesText },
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
  { reason: "high.access_cut", test: cutsAccess },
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
