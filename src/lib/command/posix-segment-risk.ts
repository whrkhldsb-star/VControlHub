import { tokenizePosixSegment } from "./posix-shell";
import type { CommandRiskLevel } from "./risk-level";

type Args = readonly string[];
/** A program that reads, unless its arguments say otherwise. `change` names what they make of it. */
type ReadRule = { reads: (args: Args) => boolean; reason?: string; change: string };

const has = (args: Args, pattern: RegExp) => args.some((arg) => pattern.test(arg));
const only = (args: Args, allowed: ReadonlySet<string>) => args.every((arg) => allowed.has(arg));

/** Programs that change nothing whatever their arguments are. */
const ALWAYS_READS: ReadonlySet<string> = new Set([
  "ls", "ll", "la", "cat", "head", "grep", "egrep", "fgrep", "df", "du", "free", "uptime", "uname", "whoami", "id", "pwd", "wc", "cut", "tr",
  "stat", "which", "whereis", "ps", "pgrep", "netstat", "lscpu", "lsblk", "lsusb", "lspci", "lsof", "last", "who", "w", "vmstat",
  "iostat", "mpstat", "printenv", "true", "echo", "printf", "test", "[", "[[", "nproc", "arch", "basename", "dirname", "realpath", "readlink",
  "sha256sum", "md5sum", "tac", "nl", "column", "jq", "diff", "zcat", "zgrep", "sleep",
]);

const HOSTNAME_READS = new Set(["-f", "-i", "-I", "-s", "-d", "-a", "-A", "-y", "--fqdn", "--ip-address", "--all-ip-addresses", "--short", "--domain", "--alias"]);
const ROUTE_READS = new Set(["-n", "-e", "-ee", "-c", "-v", "-4", "-6", "-a", "inet", "inet6", "show", "print"]);
const GIT_REF_LISTS = new Set(["-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "-l", "--list", "--show-current", "--no-color", "--sort"]);
/** Options of git that run a program, write a file, work on another directory or change a branch or tag. */
const GIT_CHANGES = /^(?:-c.*|-[CdDmMf]|--(?:config-env|exec-path|upload-pack|receive-pack|git-dir|work-tree).*|--output(?:=.*)?|--(?:ext-diff|textconv|delete|force|move))$/;

function gitReads(all: Args): boolean {
  const [sub = "", ...args] = all[0] === "--no-pager" ? all.slice(1) : all;
  if (GIT_CHANGES.test(sub) || has(args, GIT_CHANGES)) return false;
  if (["status", "log", "diff", "rev-parse", "show"].includes(sub)) return true;
  // `git branch` and `git tag` create what a positional argument names.
  return (sub === "branch" || sub === "tag") && args.every((arg) => GIT_REF_LISTS.has(arg) || /^--(?:sort|format)=/.test(arg));
}

function dockerReads([sub = "", ...args]: Args): boolean {
  if (sub === "network" || sub === "volume") return args[0] === "ls" || args[0] === "inspect";
  if (sub === "logs") return !has(args, /^(?:-[a-z]*f[a-z]*|--follow)$/);
  if (sub === "stats") return has(args, /^--no-stream(?:=true)?$/);
  return ["ps", "images", "inspect", "version", "info", "top", "port"].includes(sub);
}

/** `uniq INPUT OUTPUT` overwrites its second operand. */
function uniqReads(args: Args): boolean {
  let operands = 0;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--") return operands + args.length - i - 1 < 2;
    if (/^(?:-[fsw]|--(?:skip-fields|skip-chars|check-chars))$/.test(args[i]!)) i += 1;
    else if (!args[i]!.startsWith("-")) operands += 1;
  }
  return operands < 2;
}

/**
 * `ip` takes every word it knows by its first letters (`ip a d` deletes an address), so only what is plainly a look
 * reads: an object alone, shown, listed or got. `s` is left out: `ip link s` sets.
 */
function ipReads(args: Args): boolean {
  if (has(args, /^-(?:b|ba\w*|n|netns)$/i)) return false;
  const [object = "", action = "show"] = args.filter((arg) => !arg.startsWith("-"));
  return /^(?:a|addr|address|l|link|r|ro|route|n|neigh|neighbou?r|ru|rule|m|maddr|maddress|t|tunnel)$/.test(object) &&
    /^(?:sh|sho|show|l|li|lis|list|ls|lst|g|ge|get)$/.test(action);
}

/** An awk program that only prints: no command started, no file written, and nothing but `-F` and `-v` in front of it. */
function awkReads(args: Args): boolean {
  let i = 0;
  for (; args[i]?.startsWith("-"); i += 1) {
    if (/^-[Fv]$/.test(args[i]!)) i += 1;
    else if (!/^-[Fv]/.test(args[i]!)) return false;
  }
  const text = args[i] ?? "";
  if (/\bsystem\s*\(|\bgetline\b|(?<!\|)\|(?!\|)/.test(text)) return false;
  return text.split(/[;{}]/).every((part) => { const print = part.search(/\bprintf?\b/); return print < 0 || !part.includes(">", print); });
}

const AWK: ReadRule = { reads: awkReads, change: "shell_or_interpreter_wrapper" };

const READ_RULES: ReadonlyMap<string, ReadRule> = new Map(Object.entries<ReadRule>({
  systemctl: {
    reads: ([sub = ""]) => ["status", "is-active", "is-enabled", "is-failed", "list-units", "list-unit-files", "list-timers", "show", "cat"].includes(sub),
    reason: "readonly_service_inspect", change: "service_mutation",
  },
  docker: { reads: dockerReads, reason: "readonly_docker_inspect", change: "docker_mutation" },
  git: { reads: gitReads, reason: "readonly_git_inspect", change: "git_non_readonly" },
  find: { reads: (args) => !has(args, /^-(?:exec|execdir|ok|okdir|delete|fls|fprint0?|fprintf)$/i), reason: "readonly_find", change: "shell_or_interpreter_wrapper" },
  ip: { reads: ipReads, reason: "readonly_network_inspect", change: "network_config_mutation" },
  ifconfig: {
    reads: (args) => args.length === 0 || (args.length === 1 && !/^(?:up|down|add|del|mtu|hw|netmask|broadcast|-?promisc|allmulti)$/i.test(args[0]!)),
    reason: "readonly_network_inspect", change: "network_config_mutation",
  },
  route: { reads: (args) => only(args.map((arg) => arg.toLowerCase()), ROUTE_READS), reason: "readonly_network_inspect", change: "network_config_mutation" },
  ss: { reads: (args) => !has(args, /^(?:-[a-zA-Z]*K.*|--kill)$/), reason: "readonly_network_inspect", change: "socket_kill" },
  tail: { reads: (args) => !has(args, /^(?:-[a-zA-Z]*[fF].*|--(?:follow|retry).*)$/), change: "interactive_or_follow" },
  top: { reads: (args) => has(args, /^-[a-zA-Z]*b/) && has(args, /^-[a-zA-Z]*n\d*$/), change: "interactive_or_follow" },
  journalctl: {
    reads: (args) => !has(args, /^(?:-[a-zA-Z]*f.*|--(?:follow|vacuum-.*|rotate|flush|relinquish-var|sync|setup-keys|update-catalog))$/),
    change: "journal_mutation",
  },
  dmesg: { reads: (args) => !has(args, /^(?:-[a-zA-Z]*[cCDEnwW].*|--(?:clear|read-clear|console-.*|follow.*))$/), change: "kernel_log_mutation" },
  date: { reads: (args) => !has(args, /^(?:-s.*|--set(?:=.*)?|\d{8,}(?:\.\d\d)?)$/), change: "clock_mutation" },
  file: { reads: (args) => !has(args, /^(?:-[a-zA-Z]*C.*|--compile)$/), change: "file_write_utility" },
  sar: { reads: (args) => !has(args, /^-[a-zA-Z]*o.*$/), change: "file_write_utility" },
  hostname: { reads: (args) => only(args, HOSTNAME_READS), change: "hostname_mutation" },
  sort: { reads: (args) => !has(args, /^(?:-[a-zA-Z]*[oT].*|--(?:o|com|t|files).*)$/), change: "utility_code_exec_or_write_flag" },
  rg: { reads: (args) => !has(args, /^--pre(?:-glob)?(?:=.*)?$/), change: "utility_code_exec_or_write_flag" },
  uniq: { reads: uniqReads, change: "file_write_utility" },
  awk: AWK, gawk: AWK, mawk: AWK,
}));

/** Everyday programs that change something; anything else is a program nobody here knows. */
const STANDARD_UTILITIES: ReadonlySet<string> = new Set([
  "mkdir", "touch", "cp", "mv", "ln", "tar", "gzip", "gunzip", "zip", "unzip", "sed", "nginx", "caddy", "haproxy", "apachectl", "apache2ctl",
  "pg_isready", "timedatectl", "hostnamectl", "localectl", "logrotate", "certbot", "crontab", "fdisk", "chmod", "chown", "cd",
]);

const SAFE_ENV_PREFIX_NAMES = new Set(["LC_ALL", "LANG", "LC_CTYPE", "LC_MESSAGES", "TZ", "NO_COLOR", "PAGER"]);
/** `$'\x72\x6d'`: letters written as numbers. Colour sequences (`\033[1m`) are the one everyday use. */
const SPELLED_IN_NUMBERS = /\$'[^']*\\(?!033|x1b)(?:x[0-9a-f]|[0-7]{2}|u[0-9a-f])/i;
/** A name the shell completes: `/bin/r?`, `/???/[r]m`, `{rm,x}`. `[` alone is a program. */
const WILDCARD_NAME = /[*?]|\[[^\]]{0,100}\]|\{[^}]{0,200},/;

/**
 * What a single pipeline segment does (`docker ps -a`, `systemctl status nginx`): `low` when it only reads, `medium` for
 * everything else, a program nobody knows included. Only a program whose name is hidden is `high` here; what cannot be
 * undone is told by the rules in `irreversible-rules.ts`.
 */
export function classifySingleSegment(segment: string): { level: CommandRiskLevel; reason: string; usedSudo: boolean } {
  let usedSudo = false;
  const result = (level: CommandRiskLevel, cause: string) => ({ level, reason: `${level}.${cause}`, usedSudo });
  if (SPELLED_IN_NUMBERS.test(segment)) return result("high", "obfuscated_flag_or_binary");
  const tokens = tokenizePosixSegment(segment.trim());
  if (!tokens) return result("medium", "complex_shell_syntax");

  let idx = 0;
  if (tokens[idx]?.value === "sudo") {
    usedSudo = true;
    idx += 1;
    // Only the plain non-interactive options (`-n`, `-H`, `-u <user>`, `--`) leave the command itself to be judged.
    while (tokens[idx]?.value.startsWith("-")) {
      const option = tokens[idx]!.value;
      idx += 1;
      if (option === "--") break;
      if (option === "-n" || option === "-H") continue;
      const user = tokens[idx];
      if (option !== "-u" || !user || user.hasUnquotedGlob || user.hasUnquotedBrace || !/^[A-Za-z0-9._-]+$/.test(user.value)) return result("medium", "complex_shell_syntax");
      idx += 1;
    }
    if (idx >= tokens.length) return result("medium", "sudo_empty");
  }
  // A variable set in front can turn a program that reads into one that runs code (LD_PRELOAD, PATH, GIT_EXTERNAL_DIFF, BASH_ENV).
  for (let name; (name = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(tokens[idx]?.value ?? "")); idx += 1) {
    if (!SAFE_ENV_PREFIX_NAMES.has(name[1]!)) return result("medium", "env_assignment_override");
  }

  const [name, ...rest] = tokens.slice(idx);
  if (!name) return result("medium", "empty_or_unparseable");
  // `*)` and `[Yy]*)` are the patterns of a case.
  if ((name.hasUnquotedGlob || name.hasUnquotedBrace) && WILDCARD_NAME.test(name.value) && !name.value.endsWith(")")) return result("high", "obfuscated_flag_or_binary");
  // Only a bare name or a program in a system directory is what it is called: `/tmp/cat` may be a renamed shell.
  if (name.value.includes("/") && !/^\/(?:usr\/)?s?bin\/[^/]+$/.test(name.value)) return result("medium", "unknown_binary");
  const bin = name.value.replace(/^.*\//, "");
  if (ALWAYS_READS.has(bin)) return result("low", "readonly_inspect");
  const rule = READ_RULES.get(bin);
  if (!rule) return result("medium", STANDARD_UTILITIES.has(bin) ? "standard_utility" : "unknown_binary");
  // A wildcard in front can become a file somebody named like an option (`./-delete`), and a brace expands to one.
  const hidesOption = rest.some((arg) => (arg.hasUnquotedGlob && /^[-*?[]/.test(arg.value)) || (arg.hasUnquotedBrace && /\{[^}]{0,200},/.test(arg.value)));
  if (hidesOption) return result("medium", "complex_shell_syntax");
  return rule.reads(rest.map((arg) => arg.value)) ? result("low", rule.reason ?? "readonly_inspect") : result("medium", rule.change);
}
