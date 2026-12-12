export type CommandRiskLevel = "low" | "medium" | "high" | "critical";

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

export const CRITICAL_DENYLIST_RULES: readonly PatternRule[] = [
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

export const HIGH_RISK_RULES: readonly PatternRule[] = [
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
