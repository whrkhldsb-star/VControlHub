/**
 * Deterministic server-side command risk classifier.
 *
 * Used by POST /api/commands, POST /api/commands/preview, AI hosted actions
 * (AUTO / FULL_AUTO / inline confirm), and deployment approval evaluation.
 *
 * Design principles:
 * - Pure, synchronous, zero I/O.
 * - Can only elevate risk; anything unparseable or unrecognized is classified
 *   at least "high" (never silently "low").
 * - `denylisted: true` marks catastrophic / destructive / remote-code-pipe
 *   commands that NEVER auto-execute even under FULL_AUTO.
 * - Remember: pattern classification is a change-control guardrail, NOT a
 *   security boundary (RBAC + tenant scope + live execution authz remain the
 *   authoritative boundary).
 */
import { commandMentionsSensitivePath } from "./sensitive-paths";

export type CommandRiskLevel = "low" | "medium" | "high" | "critical";

export const COMMAND_RISK_CLASSIFIER_VERSION = "r19.v4";

const RISK_RANK: Record<CommandRiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

export function maxRiskLevel(...levels: Array<CommandRiskLevel | null | undefined>): CommandRiskLevel {
  let highest: CommandRiskLevel = "low";
  for (const level of levels) {
    if (level && RISK_RANK[level] > RISK_RANK[highest]) {
      highest = level;
    }
  }
  return highest;
}

export function isHighOrCriticalRisk(level: CommandRiskLevel): boolean {
  return RISK_RANK[level] >= RISK_RANK.high;
}

export interface CommandRiskAssessment {
  level: CommandRiskLevel;
  reasons: string[];
  denylisted: boolean;
  sensitivePath: boolean;
  version: string;
}

type PatternRule = {
  test: (command: string) => boolean;
  reason: string;
};

const RM_START = /(?:^|[\s(!'"`])rm\s+/i;
const RM_FLAG_WORD = /^-[a-zA-Z]*[rf][a-zA-Z]*$/i;
const RM_RF_WORD = /^[a-zA-Z]*[rf][a-zA-Z]*$/i;
const RM_CRITICAL_TARGET =
  /^(?:\/(?:$|\*|['"`])|\/(?:etc|usr|var|bin|sbin|lib|lib64|boot|root|home|opt|srv|sys|proc|dev)(?:\/?\*|$|['"`])|~(?:\/?\*|$|['"`]))/i;

/**
 * Linear-time check for `rm ... -rf ... / | /<sysdir> | ~` (and `sudo ... rm ...`).
 * Replaces the former `-(?:[a-zA-Z]*[rf][a-zA-Z]*\s+)*` regex, which backtracked
 * exponentially (2^n) on repeated `rf` tokens and blocked the Node event loop.
 */
function matchesDestructiveRmRoot(command: string): boolean {
  for (const seg of command.split(/[;&|\n]/)) {
    const start = RM_START.exec(seg);
    if (!start) continue;
    const tokens = seg.slice(start.index + start[0].length).split(/\s+/);
    for (let i = 0; i < tokens.length; i += 1) {
      if (!RM_FLAG_WORD.test(tokens[i]!)) continue;
      let j = i + 1;
      while (j < tokens.length && RM_RF_WORD.test(tokens[j]!)) j += 1;
      if (j < tokens.length && tokens[j]!.toLowerCase() === "--no-preserve-root") j += 1;
      if (j < tokens.length && RM_CRITICAL_TARGET.test(tokens[j]!)) return true;
      i = j - 1;
    }
  }
  return false;
}

/**
 * Linear-time segment scan: returns true if any `[;&|\n]`-delimited statement
 * matches `head` followed later in the same statement by `tail`. Avoids O(n^2)
 * backtracking from `head[^;&|\n]*tail` when `head` repeats without `tail`.
 */
function matchesInStatement(command: string, head: RegExp, tail: RegExp): boolean {
  for (const seg of command.split(/[;&|\n]/)) {
    const first = head.exec(seg);
    if (!first) continue;
    if (tail.test(seg.slice(first.index + first[0].length))) return true;
  }
  return false;
}

const PIPE_SHELL_TARGET = /^(?:ba|da|z|k|a)?sh\b/i;

/**
 * Linear-time check for `<source> ... | [sudo -flags...] sh` on a single line.
 * Avoids O(n^2) backtracking from `source[^|\n]*\|...` and repeated `sudo -x`.
 */
function matchesPipeToShell(command: string, source: RegExp): boolean {
  for (const line of command.split("\n")) {
    const parts = line.split("|");
    for (let i = 0; i + 1 < parts.length; i += 1) {
      if (!source.test(parts[i]!)) continue;
      const rhs = parts[i + 1]!.trimStart();
      if (PIPE_SHELL_TARGET.test(rhs)) return true;
      if (/^sudo\s+/i.test(rhs)) {
        const tokens = rhs.split(/\s+/);
        let idx = 1;
        while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx += 1;
        if (idx < tokens.length && PIPE_SHELL_TARGET.test(tokens[idx]!)) return true;
      }
    }
  }
  return false;
}

const WINDOWS_DESTRUCTIVE_SIMPLE =
  /\b(?:format\s+[a-z]:|diskpart\b|bcdedit\b|rd\s+\/s\s+\/q\s+[a-z]:\\(?:\s|$)|Stop-Computer\b|Restart-Computer\b|shutdown\s+\/[rs]\b)/i;

/**
 * Linear-time check for Windows destructive commands, including
 * `Remove-Item ... -Recurse ... <drive>:\` without nested `[^;&|\n]*` backtracking.
 */
function matchesWindowsDestructive(command: string): boolean {
  if (WINDOWS_DESTRUCTIVE_SIMPLE.test(command)) return true;
  for (const seg of command.split(/[;&|\n]/)) {
    const rm = /\bRemove-Item\s+/i.exec(seg);
    if (!rm) continue;
    const afterRm = seg.slice(rm.index + rm[0].length);
    const rec = /-Recurse\s+/i.exec(afterRm);
    if (!rec) continue;
    if (/[a-z]:\\(?:\s|$|\*)/i.test(afterRm.slice(rec.index + rec[0].length))) return true;
  }
  return false;
}

const CRITICAL_DENYLIST_RULES: PatternRule[] = [
  // rm -rf / or /* or system directories or ~
  {
    test: matchesDestructiveRmRoot,
    reason: "critical.destructive_rm_root",
  },
  // Disk/partition destruction tools
  {
    test: (command) => /(?:^|[;&|(\s!'"`])(?:mkfs(?:\.[a-z0-9]+)?|wipefs|shred|fdisk|sfdisk|parted|gdisk|blkdiscard)\b/i.test(command),
    reason: "critical.disk_format_or_wipe",
  },
  {
    test: (command) => matchesInStatement(command, /(?:^|[\s(!'"`])dd\b/i, /\bof=\/dev\//i),
    reason: "critical.dd_raw_device",
  },
  // Fork bomb
  {
    test: (command) => /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/.test(command),
    reason: "critical.fork_bomb",
  },
  // Host power / reboot / halt
  {
    test: (command) =>
      /(?:^|[;&|(\s!'"`])(?:shutdown|reboot|halt|poweroff|init\s+[06]|telinit\s+[06]|systemctl\s+(?:reboot|poweroff|halt|kexec))\b/i.test(command),
    reason: "critical.host_power_control",
  },
  // Firewall flush / reset
  {
    test: (command) =>
      /(?:^|[;&|(\s!'"`])(?:ufw\s+(?:reset|disable)|nft\s+flush\s+ruleset)\b/i.test(command) ||
      matchesInStatement(command, /(?:^|[\s(!'"`])iptables(?:-restore)?\s+/i, /(?:-F|--flush|-X)\b/i),
    reason: "critical.firewall_flush",
  },
  // Crontab wipe
  {
    test: (command) => matchesInStatement(command, /(?:^|[\s(!'"`])crontab\s+/i, /-r\b/i),
    reason: "critical.crontab_remove",
  },
  // Destructive SQL
  {
    test: (command) => /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i.test(command),
    reason: "critical.destructive_sql",
  },
  // Docker prune / volume removal
  {
    test: (command) => /\bdocker\s+(?:system\s+prune|volume\s+(?:rm|prune))\b/i.test(command),
    reason: "critical.docker_prune_or_volume_rm",
  },
  // Remote code piped to shell or eval
  {
    test: (command) => matchesPipeToShell(command, /\b(?:curl|wget|fetch)\b/i),
    reason: "critical.remote_pipe_to_shell",
  },
  {
    test: (command) => matchesPipeToShell(command, /\bbase64\s+(?:-d|--decode)\b/i),
    reason: "critical.encoded_pipe_to_shell",
  },
  {
    test: (command) => /(?:^|[;&|(\s!'"`])eval\s+/i.test(command),
    reason: "critical.shell_eval",
  },
  // Windows destructive commands
  {
    test: matchesWindowsDestructive,
    reason: "critical.windows_destructive",
  },
  // Opaque encoded PowerShell payloads (cannot be inspected statically)
  {
    test: (command) =>
      matchesInStatement(command, /(?:^|[\s(!'"`])(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+/i, /(?:^|\s)-(?:e|ec|enc|encodedcommand)\b/i),
    reason: "critical.windows_encoded_command",
  },
];

function matchesInteractiveTop(command: string): boolean {
  for (const seg of command.split(/[;&|\n]/)) {
    const matcher = /\btop\b/gi;
    let lastEnd = -1;
    let m: RegExpExecArray | null;
    while ((m = matcher.exec(seg)) !== null) {
      lastEnd = m.index + m[0].length;
    }
    if (lastEnd === -1) continue;
    // If the last `top` in the statement does not have `-b ... -n 1` after it,
    // at least one `top` invocation is interactive (blocking).
    const afterLastTop = seg.slice(lastEnd);
    const batch = /^\s+/.test(afterLastTop) ? /-b/.exec(afterLastTop) : null;
    if (!batch || !/-n\s*1/i.test(afterLastTop.slice(batch.index + 2))) return true;
  }
  return false;
}

const HIGH_RISK_RULES: PatternRule[] = [
  // Package managers
  {
    test: (command) =>
      /\b(?:apt(?:-get)?|yum|dnf|apk|zypper|pacman|brew|pip3?|npm|pnpm|yarn|gem|cargo|choco|winget)\s+(?:install|remove|purge|uninstall|upgrade|dist-upgrade|autoremove|add|del)\b/i.test(command),
    reason: "high.package_management",
  },
  // Service mutations
  {
    test: (command) =>
      /\b(?:systemctl|service|rc-service|supervisorctl)\s+(?:restart|stop|start|disable|enable|mask|kill)\b/i.test(command),
    reason: "high.service_mutation",
  },
  // Docker mutations
  {
    test: (command) =>
      /\bdocker(?:\s+compose|-compose)?\s+(?:run|rm|stop|kill|restart|exec|up|down|build|push|pull|network\s+rm|image\s+rm|rmi)\b/i.test(command),
    reason: "high.docker_mutation",
  },
  // Config/file mutation under /etc or in-place edits
  {
    test: (command) =>
      /(?:^|[;&|(\s])tee\b/i.test(command) ||
      matchesInStatement(command, /(?:^|[\s(])(?:sed|perl)\s+/i, /-i\b/i),
    reason: "high.file_write_utility",
  },
  {
    test: (command) => matchesInStatement(command, /(?:^|[\s(])(?:cp|mv|ln|install)\b/i, /\/etc\//i),
    reason: "high.etc_modification",
  },
  // Recursive permission/ownership changes
  {
    test: (command) => matchesInStatement(command, /\b(?:chmod|chown|chgrp)\s+/i, /(?:-[a-zA-Z]*R|--recursive)\b/i),
    reason: "high.recursive_permission_change",
  },
  // Process termination / kernel / mounts / file deletion
  {
    test: (command) =>
      /(?:^|[;&|(\s])(?:kill|killall|pkill|rm|rmdir|unlink|mount|umount|sysctl\s+-w|useradd|userdel|usermod|passwd|visudo)\b/i.test(command),
    reason: "high.system_or_file_mutation",
  },
  // Network transfer / exfiltration tools
  {
    test: (command) =>
      /(?:^|[;&|(\s])(?:wget|nc|ncat|netcat|socat|scp|sftp|rsync|ssh|ftp|telnet)\b/i.test(command),
    reason: "high.network_tool",
  },
  // Shell wrappers / arbitrary code execution / utility hook flags
  {
    test: (command) =>
      /\b(?:(?:ba|da|z|k|a)?sh\s+-[a-zA-Z]*c|env\s+\S|xargs\b|(?:python3?|node|ruby|perl|php)\s+-(?:c|e|r)\b)/i.test(command) ||
      matchesInStatement(command, /\bfind\b/i, /-(?:exec|execdir|ok|okdir|delete|fls|fprint0?|fprintf)(?=\s|$|['"])/i) ||
      matchesInStatement(command, /\bawk\b/i, /system\s*\(/i),
    reason: "high.shell_or_interpreter_wrapper",
  },
  // Code execution or arbitrary file-write flags on standard utilities (tar/zip/sort/git/certbot/rg)
  {
    test: (command) =>
      matchesInStatement(command, /\btar\b/i, /(?:--to-command|--checkpoint-action|--use-compress-program|--rsh-command|\s-I(?:\s|$|\S))/i) ||
      matchesInStatement(command, /\bzip\b/i, /(?:-TT|--unzip-command)/i) ||
      matchesInStatement(command, /\bsort\b/i, /(?:--compress-program|--output(?:\s|=)|--files0-from|\s-[a-zA-Z]*o(?:\s|\S))/i) ||
      matchesInStatement(command, /\bcertbot\b/i, /--[a-z-]*hook/i) ||
      matchesInStatement(command, /\brg\b/i, /--pre(?:-glob)?(?:\s|=|$)/i) ||
      matchesInStatement(command, /\bgit\b/i, /(?:\s-c(?:\s|=|\S)|\s--config-env|\s--exec-path|\s--upload-pack|\s--receive-pack|\s--output(?:\s|=)|\s--ext-diff|\s--textconv)/i),
    reason: "high.utility_code_exec_or_write_flag",
  },
  // Interactive / streaming / infinite follow commands (must never auto-run)
  {
    test: (command) =>
      /\b(?:watch|htop|vim?|nano|less|more)\b/i.test(command) ||
      matchesInStatement(command, /\b(?:tail|journalctl|docker\s+logs)\s+/i, /(?:-[a-zA-Z]*f|--follow)/i) ||
      matchesInStatement(command, /\bdmesg\s+/i, /(?:-[a-zA-Z]*[wW]|--follow)/i) ||
      matchesInteractiveTop(command),
    reason: "high.interactive_or_follow",
  },
];

const SAFE_READ_ONLY_BINARIES = new Set([
  "ls",
  "ll",
  "la",
  "cat",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "df",
  "du",
  "free",
  "uptime",
  "uname",
  "whoami",
  "id",
  "pwd",
  "wc",
  "cut",
  "tr",
  "stat",
  "file",
  "which",
  "whereis",
  "ps",
  "pgrep",
  "netstat",
  "lscpu",
  "lsblk",
  "lsusb",
  "lspci",
  "lsof",
  "last",
  "who",
  "w",
  "vmstat",
  "iostat",
  "mpstat",
  "sar",
  "printenv",
  "true",
  "echo",
  "printf",
  "test",
  "nproc",
  "arch",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "sha256sum",
  "md5sum",
  "tac",
  "nl",
  "column",
]);

const MEDIUM_UTILITY_BINARIES = new Set([
  "mkdir",
  "touch",
  "cp",
  "mv",
  "tar",
  "gzip",
  "gunzip",
  "zip",
  "unzip",
  "nginx",
  "caddy",
  "haproxy",
  "apachectl",
  "apache2ctl",
  "pg_isready",
  "timedatectl",
  "hostnamectl",
  "localectl",
  "logrotate",
  "certbot",
]);

const WINDOWS_PWSH_WRAPPER_RE =
  /^(?:(?:powershell|pwsh)(?:\.exe)?\s+(?:-(?:NoProfile|NonInteractive|NoLogo|Command|c)\s+)*)/i;

const WINDOWS_SAFE_CMDLET_RE =
  /^Get-(?:Service|Process|ChildItem|Content|Date|ComputerInfo|Volume|Disk|NetIPAddress|NetTCPConnection|EventLog|WinEvent|CimInstance|WmiObject)(?:\s|$)/i;

const WINDOWS_SAFE_SIMPLE_READ_RE = /^(?:whoami|dir|type)(?:\.exe)?(?:\s|$)/i;
const WINDOWS_NOARG_READ_RE = /^(?:hostname|ver)(?:\.exe)?(?:\s+\/\?)?\s*$/i;
const WINDOWS_SYSTEMINFO_RE = /^systeminfo(?:\.exe)?(?:\s+(.*))?$/i;
const WINDOWS_TASKLIST_RE = /^tasklist(?:\.exe)?(?:\s+(.*))?$/i;
const WINDOWS_IPCONFIG_RE = /^ipconfig(?:\.exe)?(?:\s+(.*))?$/i;
const WINDOWS_SAFE_FORMATS = new Set(["table", "list", "csv"]);

/** Tokenize simple Windows CLI arguments; rejects cmd escapes (`^`) or unmatched quotes. */
function tokenizeSimpleWindowsArgs(rawArgs: string): Array<{ value: string; quoted: boolean }> | null {
  const args = rawArgs.trim();
  if (!args) return [];
  if (args.includes("^")) return null;
  const out: Array<{ value: string; quoted: boolean }> = [];
  let i = 0;
  while (i < args.length) {
    while (i < args.length && /\s/.test(args[i]!)) i += 1;
    if (i >= args.length) break;
    const ch = args[i]!;
    if (ch === '"' || ch === "'") {
      const close = args.indexOf(ch, i + 1);
      if (close === -1) return null;
      const val = args.slice(i + 1, close);
      i = close + 1;
      if (i < args.length && !/\s/.test(args[i]!)) return null;
      out.push({ value: val, quoted: true });
    } else {
      let end = i;
      while (end < args.length && !/\s/.test(args[end]!)) {
        if (args[end] === '"' || args[end] === "'") return null;
        end += 1;
      }
      out.push({ value: args.slice(i, end), quoted: false });
      i = end;
    }
  }
  return out;
}

function isSafeWindowsIpconfigArgs(rawArgs: string): boolean {
  const tokens = tokenizeSimpleWindowsArgs(rawArgs);
  if (!tokens) return false;
  for (let i = 0; i < tokens.length; i++) {
    const { value, quoted } = tokens[i]!;
    if (quoted) return false;
    const token = value.toLowerCase();
    if (token === "/all" || token === "/allcompartments" || token === "/displaydns" || token === "/?") {
      continue;
    }
    if ((token === "/showclassid" || token === "/showclassid6") && i + 1 < tokens.length) {
      const adapter = tokens[i + 1]!.value;
      if (adapter && !adapter.startsWith("/") && !adapter.startsWith("-")) {
        i += 1;
        continue;
      }
    }
    return false;
  }
  return true;
}

function isSafeWindowsSysteminfoArgs(rawArgs: string): boolean {
  const tokens = tokenizeSimpleWindowsArgs(rawArgs);
  if (!tokens) return false;
  for (let i = 0; i < tokens.length; i++) {
    const { value, quoted } = tokens[i]!;
    if (quoted) return false;
    const token = value.toLowerCase();
    if (token === "/nh" || token === "-nh" || token === "/?") continue;
    if ((token === "/fo" || token === "-fo") && i + 1 < tokens.length) {
      const fmt = tokens[i + 1]!;
      if (!fmt.quoted && WINDOWS_SAFE_FORMATS.has(fmt.value.toLowerCase())) {
        i += 1;
        continue;
      }
    }
    return false;
  }
  return true;
}

function isSafeWindowsTasklistArgs(rawArgs: string): boolean {
  const tokens = tokenizeSimpleWindowsArgs(rawArgs);
  if (!tokens) return false;
  for (let i = 0; i < tokens.length; i++) {
    const { value, quoted } = tokens[i]!;
    if (quoted) return false;
    const token = value.toLowerCase();
    if (
      token === "/svc" || token === "-svc" ||
      token === "/apps" || token === "-apps" ||
      token === "/v" || token === "-v" ||
      token === "/nh" || token === "-nh" ||
      token === "/?"
    ) {
      continue;
    }
    if (token === "/m" || token === "-m") {
      if (i + 1 < tokens.length) {
        const next = tokens[i + 1]!;
        if (!next.quoted && !next.value.startsWith("/") && !next.value.startsWith("-")) {
          i += 1;
        }
      }
      continue;
    }
    if ((token === "/fo" || token === "-fo") && i + 1 < tokens.length) {
      const fmt = tokens[i + 1]!;
      if (!fmt.quoted && WINDOWS_SAFE_FORMATS.has(fmt.value.toLowerCase())) {
        i += 1;
        continue;
      }
    }
    if ((token === "/fi" || token === "-fi") && i + 1 < tokens.length) {
      const filter = tokens[i + 1]!.value.trim();
      if (filter && !filter.startsWith("/") && !filter.startsWith("-")) {
        i += 1;
        continue;
      }
    }
    return false;
  }
  return true;
}

function isSafeWindowsReadOnlyCommand(command: string): boolean {
  const body = command.trim().replace(WINDOWS_PWSH_WRAPPER_RE, "").trim();
  if (!body) return false;
  if (WINDOWS_SAFE_CMDLET_RE.test(body)) return true;
  if (WINDOWS_SAFE_SIMPLE_READ_RE.test(body)) return true;
  if (WINDOWS_NOARG_READ_RE.test(body)) return true;
  const ipconfig = WINDOWS_IPCONFIG_RE.exec(body);
  if (ipconfig) return isSafeWindowsIpconfigArgs(ipconfig[1] ?? "");
  const sysinfo = WINDOWS_SYSTEMINFO_RE.exec(body);
  if (sysinfo) return isSafeWindowsSysteminfoArgs(sysinfo[1] ?? "");
  const tasklist = WINDOWS_TASKLIST_RE.exec(body);
  if (tasklist) return isSafeWindowsTasklistArgs(tasklist[1] ?? "");
  return false;
}

function hasWindowsChainOrPipe(command: string): boolean {
  const afterPwshFlags = command.replace(
    /^(?:powershell|pwsh)(?:\.exe)?\s+(?:-(?:NoProfile|NonInteractive|NoLogo|Command|c)\s+)*/i,
    "",
  );
  return (
    /[|&;<>`(){}$@\r\n\u2013\u2014\u2015]/.test(command) ||
    /\\\\|(?:^|[\s"'=])\/\//.test(command) ||
    /::/.test(command) ||
    // Block PowerShell parameter abbreviations/aliases for -Wait and -ComputerName
    // (including Unicode dashes U+2013/U+2014/U+2015 that PowerShell accepts as `-`).
    /(?:^|\s)[-\u2013\u2014\u2015](?:w|wa|wai|wait|cn|c|co|com|comp|compu|comput|compute|computer|computern|computerna|computernam|computername|servername)\b/i.test(afterPwshFlags) ||
    /\b(?:iex|Invoke-Expression|Invoke-Command|Start-Process|icm|saps)\b/i.test(command)
  );
}

/**
 * Remove benign redirections before checking for output redirections: stderr to /dev/null or to stdout, and
 * stdout (or both) discarded to exactly /dev/null (`>/dev/null`, `&>/dev/null`). The target must end there: a
 * longer path that merely starts with /dev/null is still a write.
 */
function stripBenignNullRedirects(command: string): string {
  return command
    .replace(/\b2\s*>\s*\/dev\/null\b/g, " ")
    .replace(/\b2\s*>&\s*1\b/g, " ")
    .replace(/&>\s*\/dev\/null(?=\s|$|[;&|)])/g, " ")
    .replace(/(?<![\w>&])1?>\s*\/dev\/null(?=\s|$|[;&|)])/g, " ");
}

function hasWriteRedirection(command: string): boolean {
  const stripped = stripBenignNullRedirects(command);
  return /(?:^|[^0-9])(?:>>?|<<|<>\s*|&>>?)\s*\S/.test(stripped);
}

/** `-o /dev/null` / `--output /dev/null` / `--output=/dev/null`: an output that is thrown away. */
const DISCARDED_OUTPUT_FLAG = /(^|\s)(?:-o|--output)(?:\s+|=)\/dev\/null(?=\s|$|[;&|)])/g;

/** Raw (quote-blind) chain / substitution syntax: what a Windows command line is still refused for. */
function hasCommandSubstitutionOrChain(command: string): boolean {
  const stripped = stripBenignNullRedirects(command);
  return /\$\(|`|[<>]\(|;|&&|\|\||&|\n/.test(stripped);
}

export type ShellChain = {
  /** Statements split on unquoted `&&`, `||`, `;` and newlines; each is its pipeline's segments (split on `|`). */
  statements: string[][];
  /** Command or process substitution, backticks, or a background `&`: never judged statement by statement. */
  unsafe: boolean;
  /** An operator with nothing on one side (`a &&`, `| b`, `;;`). */
  malformed: boolean;
};

/**
 * Split a POSIX command line into its statements and pipeline segments, respecting quotes: an operator inside
 * `'...'` or `"..."` (`grep -E "error|warn"`, `echo "a; b"`) is text, not syntax. Linear in the input.
 *
 * Substitution is reported as unsafe wherever the shell would still perform it: `$(` and backticks outside
 * single quotes (double quotes do not stop them), `<(` / `>(` outside quotes. A lone `&` that is not part of a
 * redirection (`>&`, `<&`, `&>`) runs the statement in the background and is unsafe too.
 *
 * A comment is unsafe as well. The shell drops everything from an unquoted `#` that starts a word to the end of
 * the line, quotes included, while this parser would open a string at a quote inside the comment and read the
 * lines after it as text (`echo ok # don't` + newline + `kubectl delete ns prod # it's` is two commands, not one
 * `echo`). Nothing after such a `#` can be trusted to be what the shell runs, so the command is never judged
 * statement by statement.
 */
export function parseShellChain(command: string): ShellChain {
  const statements: string[][] = [];
  const operators: string[] = [];
  let pipeline: string[] = [];
  let current = "";
  let unsafe = false;
  let malformed = false;
  let inSingle = false;
  let inDouble = false;
  const endSegment = () => { pipeline.push(current); current = ""; };
  const endStatement = (operator: string) => {
    endSegment();
    statements.push(pipeline);
    operators.push(operator);
    pipeline = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      current += ch;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      // An escaped character is text (outside single quotes), whatever it is.
      current += ch + next;
      i += 1;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(")) unsafe = true;
    if (inDouble) {
      if (ch === '"') inDouble = false;
      current += ch;
      continue;
    }
    if (ch === "'") { inSingle = true; current += ch; continue; }
    if (ch === '"') { inDouble = true; current += ch; continue; }
    if ((ch === "<" || ch === ">") && next === "(") unsafe = true;
    // A word starts at the beginning of a segment, after a blank or after an operator character.
    if (ch === "#" && (current === "" || /[\s()<>&]$/.test(current))) unsafe = true;
    if (ch === "\n" || ch === ";") { endStatement(ch); continue; }
    if (ch === "&" && next === "&") { endStatement("&&"); i += 1; continue; }
    if (ch === "|" && next === "|") { endStatement("||"); i += 1; continue; }
    if (ch === "|") { endSegment(); continue; }
    if (ch === "&") {
      const previous = command[i - 1];
      // Part of a redirection (`>&2`, `<&3`, `&>file`): left for the write-redirection check.
      if (previous !== ">" && previous !== "<" && next !== ">") unsafe = true;
    }
    current += ch;
  }
  endSegment();
  statements.push(pipeline);
  const kept: string[][] = [];
  statements.forEach((segments, index) => {
    const empty = segments.length === 1 && segments[0]!.trim() === "";
    if (empty) {
      // Blank lines and a trailing `;` are not statements; anything else with an empty side is malformed.
      const before = index === 0 ? undefined : operators[index - 1];
      const after = operators[index];
      const blank = (before === undefined || before === "\n" || before === ";") && (after === undefined || after === "\n");
      if (!blank) malformed = true;
      return;
    }
    if (segments.some((segment) => segment.trim() === "")) malformed = true;
    kept.push(segments);
  });
  return { statements: kept, unsafe, malformed };
}

const SAFE_ENV_PREFIX_NAMES = new Set(["LC_ALL", "LANG", "LC_CTYPE", "LC_MESSAGES", "TZ", "NO_COLOR", "PAGER"]);

type PosixToken = {
  value: string;
  quoted: boolean;
  escaped: boolean;
  hasUnquotedGlob: boolean;
  hasUnquotedBrace: boolean;
};

/**
 * Real POSIX shell word tokenizer for a single pipeline segment.
 * Unquotes `'...'`, `"..."`, and backslash escapes so obfuscated flags or binaries
 * (`find /srv -de''lete`, `rg --p''re=rm`, `sort '-o'`, `find /srv -dele\te`)
 * are evaluated as bash actually executes them. Returns `null` on unclosed quotes,
 * ANSI-C `$'...'`, `$` variable/command expansion, or backticks (caller fails closed to `high`).
 */
function tokenizePosixSegment(segment: string): PosixToken[] | null {
  const tokens: PosixToken[] = [];
  let value = "";
  let inToken = false;
  let quoted = false;
  let escaped = false;
  let hasUnquotedGlob = false;
  let hasUnquotedBrace = false;
  let inSingle = false;
  let inDouble = false;
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        value += ch;
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        i += 1;
        continue;
      }
      if (ch === "$" || ch === "`") return null;
      if (ch === "\\" && i + 1 < segment.length) {
        const next = segment[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
          value += next;
          escaped = true;
          i += 2;
          continue;
        }
      }
      value += ch;
      i += 1;
      continue;
    }
    if (ch === "'" ) {
      inSingle = true;
      inToken = true;
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      inToken = true;
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === "$" || ch === "`") return null;
    if (ch === "\\") {
      if (i + 1 >= segment.length) return null;
      value += segment[i + 1]!;
      inToken = true;
      escaped = true;
      i += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push({ value, quoted, escaped, hasUnquotedGlob, hasUnquotedBrace });
        value = "";
        inToken = false;
        quoted = false;
        escaped = false;
        hasUnquotedGlob = false;
        hasUnquotedBrace = false;
      }
      i += 1;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "[") hasUnquotedGlob = true;
    if (ch === "{") hasUnquotedBrace = true;
    value += ch;
    inToken = true;
    i += 1;
  }

  if (inSingle || inDouble) return null;
  if (inToken) tokens.push({ value, quoted, escaped, hasUnquotedGlob, hasUnquotedBrace });
  return tokens;
}

/** Classify a single pipeline segment (e.g. `docker ps -a` or `systemctl status nginx`). */
function classifySingleSegment(segment: string): { level: CommandRiskLevel; reason: string; usedSudo: boolean; normalizedText: string | null } {
  const trimmed = segment.trim();
  if (!trimmed) return { level: "high", reason: "high.empty_or_unparseable", usedSudo: false, normalizedText: null };

  const tokens = tokenizePosixSegment(trimmed);
  if (!tokens || tokens.length === 0) {
    return { level: "high", reason: "high.complex_shell_syntax", usedSudo: false, normalizedText: null };
  }

  let idx = 0;
  let usedSudo = false;
  if (tokens[idx]!.value === "sudo") {
    if (tokens[idx]!.quoted || tokens[idx]!.escaped) {
      return { level: "high", reason: "high.obfuscated_flag_or_binary", usedSudo: true, normalizedText: tokens.map((t) => t.value).join(" ") };
    }
    usedSudo = true;
    idx += 1;
    // Allow only minimal non-interactive sudo options (`-n`, `-H`, `-u <user>`, `--`).
    // Any other option (`-s`, `-i`, `-e`, `-E`, `-g`, combined flags, or glob/brace
    // operands such as `sudo -u * ls`) fails closed to `high`.
    while (idx < tokens.length && tokens[idx]!.value.startsWith("-")) {
      const flag = tokens[idx]!;
      if (flag.quoted || flag.escaped || flag.hasUnquotedGlob || flag.hasUnquotedBrace) {
        return { level: "high", reason: "high.obfuscated_flag_or_binary", usedSudo, normalizedText: tokens.map((t) => t.value).join(" ") };
      }
      if (flag.value === "--") {
        idx += 1;
        break;
      }
      if (flag.value === "-n" || flag.value === "-H") {
        idx += 1;
        continue;
      }
      if (flag.value === "-u" && idx + 1 < tokens.length) {
        const targetUser = tokens[idx + 1]!;
        if (
          targetUser.quoted ||
          targetUser.escaped ||
          targetUser.hasUnquotedGlob ||
          targetUser.hasUnquotedBrace ||
          !/^[A-Za-z0-9._-]+$/.test(targetUser.value)
        ) {
          return { level: "high", reason: "high.complex_shell_syntax", usedSudo, normalizedText: tokens.map((t) => t.value).join(" ") };
        }
        idx += 2;
        continue;
      }
      return { level: "high", reason: "high.complex_shell_syntax", usedSudo, normalizedText: tokens.map((t) => t.value).join(" ") };
    }
  }
  if (idx >= tokens.length) {
    return { level: "high", reason: "high.sudo_empty", usedSudo, normalizedText: tokens.map((t) => t.value).join(" ") };
  }

  // Inspect leading VAR=val env assignments before stripping: hijacking variables
  // like LD_PRELOAD, PATH, GIT_EXTERNAL_DIFF, BASH_ENV can turn any benign
  // read-only binary into arbitrary code execution.
  while (idx < tokens.length && /^([A-Za-z_][A-Za-z0-9_]*)=/.test(tokens[idx]!.value)) {
    const match = tokens[idx]!.value.match(/^([A-Za-z_][A-Za-z0-9_]*)=/)!;
    const envName = match[1]!;
    if (!SAFE_ENV_PREFIX_NAMES.has(envName)) {
      return { level: "high", reason: "high.env_assignment_override", usedSudo, normalizedText: tokens.map((t) => t.value).join(" ") };
    }
    idx += 1;
  }
  if (idx >= tokens.length) {
    return { level: "high", reason: "high.empty_or_unparseable", usedSudo, normalizedText: tokens.map((t) => t.value).join(" ") };
  }

  const cmdTokens = tokens.slice(idx);
  const normalizedText = cmdTokens.map((t) => t.value).join(" ");
  const parts = cmdTokens.map((t) => t.value);

  // Quoting/escaping the binary name or any CLI flag (`find /srv -de''lete`,
  // `sort '-o'`, `rg --p''re=rm`, `find /srv -dele\te`) has no legitimate
  // read-only use and is a classic filter-evasion technique.
  if (cmdTokens[0]!.quoted || cmdTokens[0]!.escaped) {
    return { level: "high", reason: "high.obfuscated_flag_or_binary", usedSudo, normalizedText };
  }
  for (const arg of cmdTokens.slice(1)) {
    if ((arg.quoted || arg.escaped) && arg.value.startsWith("-")) {
      return { level: "high", reason: "high.obfuscated_flag_or_binary", usedSudo, normalizedText };
    }
    // Any unquoted glob whose expansion can start with `-` (`-dele?e`, `*`, `?elete`,
    // `[-]delete`, `''*`) can expand against attacker-created cwd filenames like
    // `./-delete` or `./--pre=sh` into an arbitrary destructive flag.
    if (arg.hasUnquotedGlob && /^[-*?[]/.test(arg.value)) {
      return { level: "high", reason: "high.complex_shell_syntax", usedSudo, normalizedText };
    }
    // Unquoted brace expansion on flags or paths (e.g. `find /srv -{delete,print}`, `''{a,-delete}`)
    if (arg.hasUnquotedBrace && /\{[^}]*,[^}]*\}/.test(arg.value)) {
      return { level: "high", reason: "high.complex_shell_syntax", usedSudo, normalizedText };
    }
  }

  const rawBin = parts[0] ?? "";
  // Only allow fast-path classification for bare binary names or fixed system
  // directories; arbitrary paths like `/tmp/cat` may point to a renamed shell.
  if (rawBin.includes("/") && !/^\/(?:usr\/)?s?bin\/[^/]+$/.test(rawBin)) {
    return { level: "high", reason: "high.unknown_binary", usedSudo, normalizedText };
  }
  const bin = rawBin.replace(/^.*\//, "");
  const sub = parts[1] ?? "";

  if (!bin || !/^[A-Za-z0-9._-]+$/.test(bin)) {
    return { level: "high", reason: "high.unrecognized_command", usedSudo, normalizedText };
  }

  // Re-evaluate high-risk rules against the POSIX-unquoted segment text so
  // quoted/escaped flags (`rg --p''re=rm`, `sort '-o'`, `tar --to-command=...`)
  // are never downgraded by the binary fast-paths below.
  for (const rule of HIGH_RISK_RULES) {
    if (rule.test(normalizedText)) {
      return { level: "high", reason: rule.reason, usedSudo, normalizedText };
    }
  }

  const result = (level: CommandRiskLevel, reason: string) => ({ level, reason, usedSudo, normalizedText });

  // Read-only subcommands of systemctl / docker / git / nginx / caddy
  if (bin === "systemctl" && ["status", "is-active", "is-enabled", "is-failed", "list-units", "list-unit-files", "list-timers", "show", "cat"].includes(sub)) {
    return result("low", "low.readonly_service_inspect");
  }
  if (bin === "systemctl" && sub === "reload") {
    return result("medium", "medium.service_reload");
  }
  if (bin === "docker" && ["ps", "images", "logs", "inspect", "version", "info", "stats", "top", "port", "network", "volume"].includes(sub)) {
    const sub2 = parts[2] ?? "";
    if ((sub === "network" || sub === "volume") && !["ls", "inspect"].includes(sub2)) {
      return result("high", "high.docker_mutation");
    }
    return result("low", "low.readonly_docker_inspect");
  }
  if (bin === "git") {
    const args = parts.slice(1);
    const hasMutatingGitFlag = args.some(
      (a) =>
        a === "-c" ||
        a.startsWith("-c") ||
        a.startsWith("--config-env") ||
        a.startsWith("--exec-path") ||
        a.startsWith("--upload-pack") ||
        a.startsWith("--receive-pack") ||
        a === "--output" ||
        a.startsWith("--output=") ||
        a === "--ext-diff" ||
        a === "--textconv" ||
        a === "-C" ||
        a.startsWith("--git-dir") ||
        a.startsWith("--work-tree") ||
        a === "--delete" ||
        a === "-d" ||
        a === "-D" ||
        a === "-m" ||
        a === "-M" ||
        a === "-f" ||
        a === "--force" ||
        a === "--move" ||
        (sub === "tag" && (a === "-a" || a === "--annotate" || a === "-s" || a === "--sign")),
    );
    if (!hasMutatingGitFlag && ["status", "log", "diff", "rev-parse", "show"].includes(sub)) {
      return result("low", "low.readonly_git_inspect");
    }
    // `git branch` and `git tag` create refs when given any positional argument.
    if (!hasMutatingGitFlag && (sub === "branch" || sub === "tag")) {
      const subArgs = args.slice(1);
      const allowedListFlags = new Set(["-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "-l", "--list", "--show-current", "--no-color", "--sort"]);
      const readOnlyRefList = subArgs.every((a) => allowedListFlags.has(a) || a.startsWith("--sort=") || a.startsWith("--format="));
      if (readOnlyRefList) {
        return result("low", "low.readonly_git_inspect");
      }
    }
    return result("high", "high.git_non_readonly");
  }
  if (bin === "rg") {
    const args = parts.slice(1);
    const hasPreCommand = args.some((a) => a === "--pre" || a.startsWith("--pre=") || a === "--pre-glob" || a.startsWith("--pre-glob="));
    return hasPreCommand
      ? result("high", "high.utility_code_exec_or_write_flag")
      : result("low", "low.readonly_inspect");
  }
  if (bin === "uniq") {
    const args = parts.slice(1);
    const flagsWithValue = new Set(["-f", "--skip-fields", "-s", "--skip-chars", "-w", "--check-chars"]);
    let positional = 0;
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--") {
        positional += args.length - i - 1;
        break;
      }
      if (flagsWithValue.has(a)) {
        i += 1;
        continue;
      }
      if (a.startsWith("-")) continue;
      positional += 1;
    }
    // `uniq INPUT OUTPUT` overwrites the second positional path.
    return positional >= 2
      ? result("high", "high.file_write_utility")
      : result("low", "low.readonly_inspect");
  }
  if (bin === "ss") {
    const args = parts.slice(1);
    const killsSockets = args.some((a) => /^-[a-zA-Z]*K/.test(a) || a === "--kill");
    return killsSockets
      ? result("high", "high.socket_kill")
      : result("low", "low.readonly_network_inspect");
  }
  if (bin === "date") {
    const args = parts.slice(1);
    const mutatesClock = args.some((a) => a === "-s" || a.startsWith("-s") || a === "--set" || a.startsWith("--set=") || /^\d{8,}$/.test(a));
    return mutatesClock
      ? result("high", "high.clock_mutation")
      : result("low", "low.readonly_inspect");
  }
  if (bin === "sort") {
    const args = parts.slice(1);
    const hasUnsafeSortFlag = args.some(
      (a) =>
        a === "-o" ||
        /^-[a-zA-Z]*o/.test(a) ||
        a === "--output" ||
        a.startsWith("--output=") ||
        a === "--compress-program" ||
        a.startsWith("--compress-program=") ||
        a === "-T" ||
        a.startsWith("--temporary-directory") ||
        a.startsWith("--files0-from"),
    );
    return hasUnsafeSortFlag
      ? result("high", "high.utility_code_exec_or_write_flag")
      : result("low", "low.readonly_inspect");
  }
  if (bin === "hostname") {
    const args = parts.slice(1);
    const safeFlags = new Set(["-f", "-i", "-I", "-s", "-d", "-a", "-A", "-y", "--fqdn", "--ip-address", "--all-ip-addresses", "--short", "--domain", "--alias"]);
    const allSafe = args.every((a) => safeFlags.has(a));
    return allSafe
      ? result("low", "low.readonly_inspect")
      : result("high", "high.hostname_mutation");
  }
  if (bin === "ip") {
    const args = parts.slice(1).map((a) => a.toLowerCase());
    const hasMutatingIpArg = args.some((a) =>
      ["add", "del", "delete", "set", "change", "replace", "flush", "append", "prepend", "save", "restore", "exec", "netns", "batch", "-b", "-batch"].includes(a),
    );
    const hasReadOnlyIpObj = args.some((a) =>
      ["addr", "a", "address", "link", "l", "route", "r", "ro", "neigh", "n", "rule", "ru", "maddr", "tunnel"].includes(a),
    );
    return !hasMutatingIpArg && hasReadOnlyIpObj
      ? result("low", "low.readonly_network_inspect")
      : result("high", "high.network_config_mutation");
  }
  if (bin === "ifconfig") {
    const args = parts.slice(1).map((a) => a.toLowerCase());
    const safeOnly =
      args.length === 0 ||
      (args.length === 1 && !["up", "down", "add", "del", "mtu", "hw", "netmask", "broadcast", "promisc", "-promisc", "allmulti"].includes(args[0]!));
    return safeOnly
      ? result("low", "low.readonly_network_inspect")
      : result("high", "high.network_config_mutation");
  }
  if (bin === "route") {
    const args = parts.slice(1).map((a) => a.toLowerCase());
    const safeFlags = new Set(["-n", "-e", "-ee", "-c", "-v", "-4", "-6", "-a", "inet", "inet6", "show", "print"]);
    return args.every((a) => safeFlags.has(a))
      ? result("low", "low.readonly_network_inspect")
      : result("high", "high.network_config_mutation");
  }
  if (bin === "dmesg") {
    const args = parts.slice(1);
    const mutatesOrFollows = args.some(
      (a) =>
        /^-[a-zA-Z]*[cCDEnwW]/.test(a) ||
        a === "--clear" ||
        a === "--read-clear" ||
        a === "--console-off" ||
        a === "--console-on" ||
        a === "--console-level" ||
        a.startsWith("--console-level=") ||
        a === "--follow" ||
        a === "--follow-new",
    );
    return mutatesOrFollows
      ? result("high", "high.kernel_log_mutation")
      : result("low", "low.readonly_inspect");
  }
  if (bin === "journalctl") {
    const args = parts.slice(1);
    const mutatesJournal = args.some(
      (a) =>
        a.startsWith("--vacuum-") ||
        a === "--rotate" ||
        a === "--flush" ||
        a === "--relinquish-var" ||
        a === "--sync" ||
        a === "--setup-keys" ||
        a === "--update-catalog" ||
        /^-[a-zA-Z]*f/.test(a) ||
        a === "--follow",
    );
    return mutatesJournal
      ? result("high", "high.journal_mutation")
      : result("low", "low.readonly_inspect");
  }
  if (bin === "redis-cli") {
    // Connection options consume an operand. Only the command position can establish a read-only operation;
    // ordinary keys, values and hostnames may themselves be named "info" or "ping".
    let i = 1;
    while (["-h", "-p", "-n"].includes(parts[i] ?? "")) {
      if (!/^[a-z0-9._:][a-z0-9._:-]*$/i.test(parts[i + 1] ?? "")) return result("high", "high.redis_mutation");
      i += 2;
    }
    const command = parts[i]?.toLowerCase();
    const operands = parts.slice(i + 1);
    const readOnlyRedis = (command === "ping" && operands.length <= 1) ||
      (command === "info" && operands.every(section => /^[\w-]+$/.test(section))) ||
      ((command === "dbsize" || command === "time") && operands.length === 0);
    return readOnlyRedis
      ? result("medium", "medium.standard_utility")
      : result("high", "high.redis_mutation");
  }
  if (bin === "mysqladmin") {
    const lowerArgs = parts.slice(1).map((a) => a.toLowerCase());
    const hasMutatingMysql = lowerArgs.some((a) => ["drop", "shutdown", "kill", "password", "create", "flush-privileges", "reload", "refresh"].includes(a));
    return !hasMutatingMysql && lowerArgs.some((a) => ["ping", "status", "version", "extended-status", "variables", "processlist"].includes(a))
      ? result("medium", "medium.standard_utility")
      : result("high", "high.mysql_mutation");
  }
  if ((bin === "nginx" || bin === "caddy" || bin === "haproxy") && (parts.includes("-t") || sub === "validate" || parts.includes("-c"))) {
    return result("medium", "medium.config_validate");
  }
  if (bin === "top" && parts.includes("-b") && parts.some((p) => p === "-n1" || p === "-n")) {
    return result("low", "low.readonly_inspect");
  }
  if (bin === "find") {
    const hasDangerousFindFlag = parts.slice(1).some((a) => /^-(?:exec|execdir|ok|okdir|delete|fls|fprint0?|fprintf)$/i.test(a));
    return hasDangerousFindFlag
      ? result("high", "high.shell_or_interpreter_wrapper")
      : result("low", "low.readonly_find");
  }
  if (bin === "curl") {
    return isReadOnlyLoopbackCurl(parts.slice(1))
      ? result("medium", "medium.standard_utility")
      : result("high", "high.network_tool");
  }
  if (SAFE_READ_ONLY_BINARIES.has(bin)) {
    return result("low", "low.readonly_inspect");
  }
  if (MEDIUM_UTILITY_BINARIES.has(bin)) {
    return result("medium", "medium.standard_utility");
  }

  return result("high", "high.unknown_binary");
}

/** Short flags of curl that take no value and change nothing (`-sSf`, `-I`, ...). */
const CURL_BOOLEAN_SHORT = new Set(["I", "s", "S", "f", "k", "v", "i", "4", "6", "N"]);
const CURL_BOOLEAN_LONG = new Set([
  "--head", "--silent", "--show-error", "--fail", "--fail-with-body", "--insecure", "--verbose", "--include",
  "--ipv4", "--ipv6", "--no-buffer", "--compressed", "--no-progress-meter",
]);
const CURL_NUMERIC_VALUE_FLAGS = new Set(["-m", "--max-time", "--connect-timeout", "--retry", "--retry-delay", "--retry-max-time"]);
/** A loopback URL written with nothing a URL parser could read two ways (no userinfo, fragment, backslash or glob). */
const CURL_LOOPBACK_URL = /^(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3})(?::\d{1,5})?(?:[/?][A-Za-z0-9._~\-/%?&=+,:]*)?$/i;

/**
 * A `-w` format that only prints: literal text, `\n` `\r` `\t` `\\`, `%%` and plain `%{variable}` (`%{http_code}`,
 * `%{time_total}`). An allowlist, because the other `%` forms act: `%output{FILE}` writes what follows to any
 * file (`%output{/etc/cron.d/x}* * * * * root id`), `%header{name}` reads response headers, and whatever
 * `%name{...}` a later curl adds is refused before anyone has to hear of it.
 */
const CURL_WRITE_OUT_FORMAT = /^(?:[^%\\]|\\[nrt\\]|%%|%\{[a-z_0-9]+\})*$/;

/**
 * A curl invocation that only reads a service on this machine: GET or HEAD of loopback URLs (`curl -I
 * http://127.0.0.1:8080/health`, `curl -sSf localhost:3000/ready -o /dev/null -w '%{http_code}'`).
 *
 * Everything else stays high risk (`high.network_tool`): any other host (an external host is an exfiltration
 * channel, a private or link-local one is SSRF: cloud metadata, internal admin APIs), request bodies, uploads and
 * other methods (`-d`, `-F`, `-T`, `-X POST`), following redirects off the machine (`-L`), files written or read
 * (`-o` other than /dev/null, `-O`, `-K`, `-w @file`, `-w '%output{file}'`, `-H @file`), proxies, sockets, `--resolve`, credentials.
 * A pipe of its output into a shell is denylisted before this is ever consulted.
 */
function isReadOnlyLoopbackCurl(args: readonly string[]): boolean {
  let urls = 0;
  const valueOk = (flag: string, value: string | undefined): boolean => {
    if (value === undefined) return false;
    if (CURL_NUMERIC_VALUE_FLAGS.has(flag)) return /^\d{1,4}(?:\.\d{1,3})?$/.test(value);
    if (flag === "-o" || flag === "--output") return value === "/dev/null";
    if (flag === "-w" || flag === "--write-out") return value.length <= 200 && !value.startsWith("@") && CURL_WRITE_OUT_FORMAT.test(value);
    if (flag === "-H" || flag === "--header") return value.length <= 300 && !value.startsWith("@");
    if (flag === "-A" || flag === "--user-agent") return value.length <= 200;
    if (flag === "-X" || flag === "--request") return value === "GET" || value === "HEAD";
    return false;
  };
  const takesValue = (flag: string) => CURL_NUMERIC_VALUE_FLAGS.has(flag) ||
    ["-o", "--output", "-w", "--write-out", "-H", "--header", "-A", "--user-agent", "-X", "--request"].includes(flag);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      if (CURL_BOOLEAN_LONG.has(flag) && eq === -1) continue;
      if (!takesValue(flag)) return false;
      const value = eq === -1 ? args[i += 1] : arg.slice(eq + 1);
      if (!valueOk(flag, value)) return false;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      // A cluster of short flags: booleans, then at most one flag that takes the rest (or the next word).
      for (let j = 1; j < arg.length; j += 1) {
        const short = arg[j]!;
        if (CURL_BOOLEAN_SHORT.has(short)) continue;
        const flag = `-${short}`;
        if (!takesValue(flag)) return false;
        const rest = arg.slice(j + 1);
        const value = rest !== "" ? rest : args[i += 1];
        if (!valueOk(flag, value)) return false;
        break;
      }
      continue;
    }
    if (!CURL_LOOPBACK_URL.test(arg)) return false;
    urls += 1;
  }
  return urls > 0;
}

function elevateOneLevel(level: CommandRiskLevel): CommandRiskLevel {
  if (level === "low") return "medium";
  if (level === "medium") return "high";
  return level;
}

export function classifyCommandRisk(
  rawCommand: string,
  operatingSystem: string = "LINUX",
): CommandRiskAssessment {
  const command = rawCommand.trim();
  const reasons = new Set<string>();
  let denylisted = false;
  let level: CommandRiskLevel = "low";

  if (!command) {
    return {
      level: "high",
      reasons: ["high.empty_command"],
      denylisted: false,
      sensitivePath: false,
      version: COMMAND_RISK_CLASSIFIER_VERSION,
    };
  }

  // 1. Critical denylist (always checked first, across all OSes)
  for (const rule of CRITICAL_DENYLIST_RULES) {
    if (rule.test(command)) {
      denylisted = true;
      level = "critical";
      reasons.add(rule.reason);
    }
  }

  // 2. Sensitive path references (strip benign 2>/dev/null and 2>&1 first, and an output discarded with
  //    `-o /dev/null`: the null device is not a path anything can be read from or written to)
  const sensitivePath = commandMentionsSensitivePath(stripBenignNullRedirects(command).replace(DISCARDED_OUTPUT_FLAG, "$1"), operatingSystem);
  if (sensitivePath) {
    level = maxRiskLevel(level, "high");
    reasons.add("high.sensitive_path");
  }

  // 3. Windows classification
  if (operatingSystem.toUpperCase() === "WINDOWS") {
    const isSafeWinRead =
      !hasWindowsChainOrPipe(command) &&
      !hasCommandSubstitutionOrChain(command) &&
      !hasWriteRedirection(command) &&
      isSafeWindowsReadOnlyCommand(command);
    if (isSafeWinRead) {
      reasons.add("low.windows_readonly");
    } else {
      level = maxRiskLevel(level, "high");
      reasons.add("high.windows_non_readonly");
    }
    return {
      level,
      reasons: [...reasons],
      denylisted,
      sensitivePath,
      version: COMMAND_RISK_CLASSIFIER_VERSION,
    };
  }

  // 4. High-risk pattern rules
  for (const rule of HIGH_RISK_RULES) {
    if (rule.test(command)) {
      level = maxRiskLevel(level, "high");
      reasons.add(rule.reason);
    }
  }

  // 5. Write redirections & heredocs (ignoring benign 2>/dev/null and 2>&1)
  if (hasWriteRedirection(command)) {
    level = maxRiskLevel(level, "high");
    reasons.add("high.write_redirection");
  }

  // 6. Command or process substitution, backticks and background jobs can run anything: always high. A chain of
  //    statements (`&&`, `||`, `;`, newlines) is judged statement by statement below instead: `df -h && free -m`
  //    is as read-only as its parts, and an operator inside quotes is text, not a chain.
  const chain = parseShellChain(stripBenignNullRedirects(command));
  if (chain.unsafe || chain.malformed) {
    level = maxRiskLevel(level, "high");
    reasons.add("high.command_chaining");
  }

  // 7. Statement and pipeline inspection: read-only commands stay low however they are chained or piped; an
  //    unknown binary, a mutation or sudo elevates the whole command.
  const pipeSegments = chain.statements.flat();
  let anySudo = false;
  let chainedHighStatement = false;
  for (const seg of pipeSegments) {
    const segResult = classifySingleSegment(seg);
    if (chain.statements.length > 1 && isHighOrCriticalRisk(segResult.level)) chainedHighStatement = true;
    if (segResult.normalizedText) {
      for (const rule of CRITICAL_DENYLIST_RULES) {
        if (rule.test(segResult.normalizedText)) {
          denylisted = true;
          level = "critical";
          reasons.add(rule.reason);
        }
      }
    }
    level = maxRiskLevel(level, segResult.level);
    if (segResult.level !== "low" || reasons.size === 0) {
      reasons.add(segResult.reason);
    }
    if (segResult.usedSudo) anySudo = true;
  }

  // A chain with a statement that is not read-only keeps the reason a reviewer knows it by.
  if (chainedHighStatement || (chain.statements.length === 0 && !chain.malformed)) {
    level = maxRiskLevel(level, "high");
    reasons.add("high.command_chaining");
  }

  if (anySudo) {
    level = maxRiskLevel(level, elevateOneLevel(level));
    reasons.add("elevated.sudo");
  }

  if (reasons.size === 0) {
    reasons.add("low.readonly_inspect");
  }

  return {
    level,
    reasons: [...reasons],
    denylisted,
    sensitivePath,
    version: COMMAND_RISK_CLASSIFIER_VERSION,
  };
}

/**
 * Evaluate a command across multiple target operating systems and return the
 * highest-risk combined assessment.
 */
export function classifyCommandRiskForTargets(
  command: string,
  operatingSystems: readonly (string | null | undefined)[],
): CommandRiskAssessment {
  const uniqueOs = Array.from(
    new Set(
      operatingSystems.length > 0
        ? operatingSystems.map((os) => (os?.trim() ? os.trim().toUpperCase() : "LINUX"))
        : ["LINUX"],
    ),
  );
  let combined: CommandRiskAssessment | null = null;
  for (const os of uniqueOs) {
    const current = classifyCommandRisk(command, os);
    if (!combined) {
      combined = current;
      continue;
    }
    combined = {
      level: maxRiskLevel(combined.level, current.level),
      reasons: Array.from(new Set([...combined.reasons, ...current.reasons])),
      denylisted: combined.denylisted || current.denylisted,
      sensitivePath: combined.sensitivePath || current.sensitivePath,
      version: COMMAND_RISK_CLASSIFIER_VERSION,
    };
  }
  return combined ?? classifyCommandRisk(command, "LINUX");
}
