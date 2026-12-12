export const SAFE_READ_ONLY_BINARIES: ReadonlySet<string> = new Set([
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

export const MEDIUM_UTILITY_BINARIES: ReadonlySet<string> = new Set([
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
export function isReadOnlyLoopbackCurl(args: readonly string[]): boolean {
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
