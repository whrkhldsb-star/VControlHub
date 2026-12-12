import { tokenizePosixSegment } from "./posix-shell";
import { isReadOnlyLoopbackCurl, MEDIUM_UTILITY_BINARIES, SAFE_READ_ONLY_BINARIES } from "./posix-utilities";
import { HIGH_RISK_RULES, type CommandRiskLevel } from "./risk-rules";

const SAFE_ENV_PREFIX_NAMES = new Set(["LC_ALL", "LANG", "LC_CTYPE", "LC_MESSAGES", "TZ", "NO_COLOR", "PAGER"]);

/** Classify a single pipeline segment (e.g. `docker ps -a` or `systemctl status nginx`). */
export function classifySingleSegment(segment: string): { level: CommandRiskLevel; reason: string; usedSudo: boolean; normalizedText: string | null } {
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
