/**
 * Shared sensitive remote-path matcher used by both AI read tools and the
 * command risk classifier (POSIX + Windows paths).
 *
 * Pure, dependency-free so client previews and server services can share it.
 */

/** Pseudo-filesystems: `/proc/<pid>/root/...` exposes arbitrary host files, `/dev` and `/sys` are not files to read. */
export const PSEUDO_FILESYSTEM_ROOTS = /^\/(?:proc\/(?:\d+|self|thread-self)(?:\/|$)|sys(?:\/|$)|dev(?:\/|$))/;

/** Directories whose contents are credentials, wherever they sit. */
export const SENSITIVE_PATH_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".config/gcloud",
  ".azure",
  "run/secrets",
]);

/** Files that hold secrets or shell history. */
export const SENSITIVE_FILE_GLOBS = [
  ".netrc",
  ".pgpass",
  ".my.cnf",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".env",
  ".env.*",
  "*.env",
  ".htpasswd",
  ".vault-token",
  "*.tfstate",
  "*.tfstate.*",
  "*.tfvars",
  ".bash_history",
  ".zsh_history",
  ".mysql_history",
  ".psql_history",
  ".python_history",
  "consolehost_history.txt",
  ...["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"].flatMap((name) => [name, `${name}.*`]),
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.kdbx",
  "*.rdp",
];

export const SENSITIVE_FILE_NAMES = new RegExp(
  `^(?:${SENSITIVE_FILE_GLOBS.map((glob) => glob.replaceAll(".", "\\.").replaceAll("*", ".*")).join("|")})$`,
  "i",
);

/** System files that hold password hashes or private keys, and device/process nodes that are not files to read. */
export const SENSITIVE_SYSTEM_PATHS =
  /^\/(?:etc\/(?:shadow|gshadow|shadow-|gshadow-|sudoers(?:\.d(?:\/.*)?)?|ssh\/ssh_host_[^/]*_key|vcontrolhub-direct\.env|master\.passwd|kubernetes\/admin\.conf|rancher\/k3s\/k3s\.yaml|wireguard\/[^/]+\.conf)|opt\/vcontrolhub-agent(?:\/.*)?|var\/lib\/docker\/containers\/[^/]+\/config\.v2\.json|var\/backups\/vcontrolhub-config(?:\/.*)?|run\/secrets(?:\/.*)?|dev(?:\/.*)?|proc\/(?:kcore|\d+\/(?:mem|environ|maps)))$/;

/** Windows system/credential paths. */
export const WINDOWS_SENSITIVE_PATHS =
  /^[a-z]:\\(?:windows\\system32\\config\\(?:sam|security|system)|windows\\repair\\sam|windows\\ntds(?:\\|$)|windows\\system32\\inetsrv\\config\\applicationhost\.config|inetpub\\wwwroot\\web\.config|programdata\\ssh\\ssh_host_[^\\]*_key|programdata\\vcontrolhub(?:\\|$)|program files(?: \(x86\))?\\microsoft sql server\\(?:[^\\]+\\)?mssql\\backup(?:\\|$)|microsoft\\microsoft sql server\\mssql\\backup(?:\\|$)|users\\[^\\]+\\(?:\.ssh|\.aws|\.kube|\.azure|\.docker|appdata\\(?:roaming|local)\\(?:microsoft\\credentials|microsoft\\protect|gcloud|microsoft\\windows\\powershell\\psreadline\\consolehost_history\.txt)))/i;

/** Representative sensitive paths used to detect glob patterns (e.g. `/etc/shado?`, `/root/.ss?/id_<star>`, `/<star>/shadow`). */
const CANONICAL_SENSITIVE_PROBE_PATHS = [
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/sudoers",
  "/etc/sudoers.d/local",
  "/etc/ssh/ssh_host_ed25519_key",
  "/etc/ssh/ssh_host_rsa_key",
  "/etc/vcontrolhub-direct.env",
  "/etc/kubernetes/admin.conf",
  "/etc/rancher/k3s/k3s.yaml",
  "/etc/wireguard/wg0.conf",
  "/opt/vcontrolhub-agent/agent.py",
  "/root/.ssh/id_rsa",
  "/root/.ssh/id_ed25519",
  "/root/.aws/credentials",
  "/root/.kube/config",
  "/root/.docker/config.json",
  "/root/.env",
  "/root/.bash_history",
  "/home/user/.ssh/id_rsa",
  "/home/user/.ssh/id_ed25519",
  "/home/user/.env",
  "/srv/app/.env",
  "/var/lib/docker/containers/abc/config.v2.json",
  "/var/backups/vcontrolhub-config/app.env",
  "/run/secrets/db_password",
  "/proc/1/environ",
  "/proc/self/environ",
  "/dev/sda",
];

const CANONICAL_SENSITIVE_PROBE_NAMES = [
  "shadow",
  "gshadow",
  "sudoers",
  ".env",
  ".env.local",
  ".env.production",
  "app.env",
  ".netrc",
  ".pgpass",
  ".my.cnf",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".htpasswd",
  ".vault-token",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "server.pem",
  "server.key",
  "terraform.tfstate",
  "secrets.tfvars",
  ".bash_history",
  ".zsh_history",
  "agent.py",
  "vcontrolhub-direct.env",
];

function collapsePathSegments(segments: string[]): string[] {
  const stack: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack;
}

type GlobToken =
  | { kind: "star" }
  | { kind: "qmark" }
  | { kind: "literal"; char: string }
  | { kind: "class"; negated: boolean; chars: Set<string>; ranges: Array<[number, number]> };

/**
 * Parse a POSIX glob pattern into linear DP tokens so glob matching runs in
 * guaranteed O(|pattern| * |target|) time with zero RegExp compilation or
 * catastrophic backtracking (e.g. `*a*a*a*...*z` or repeated glob tokens).
 * Returns `null` on oversized or malformed bracket patterns (caller fails closed).
 */
function parseSimpleGlob(pattern: string): GlobToken[] | null {
  if (pattern.length > 256) return null;
  const lower = pattern.toLowerCase();
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < lower.length) {
    const ch = lower[i]!;
    if (ch === "*") {
      while (lower[i + 1] === "*") i += 1;
      tokens.push({ kind: "star" });
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
    } else if (ch === "[") {
      const close = lower.indexOf("]", i + 1);
      if (close === -1) return null;
      let inner = lower.slice(i + 1, close);
      const negated = inner.startsWith("!") || inner.startsWith("^");
      if (negated) inner = inner.slice(1);
      if (!inner) return null;
      const chars = new Set<string>();
      const ranges: Array<[number, number]> = [];
      for (let j = 0; j < inner.length; j += 1) {
        if (j + 2 < inner.length && inner[j + 1] === "-") {
          const start = inner.charCodeAt(j);
          const end = inner.charCodeAt(j + 2);
          if (start > end) return null;
          ranges.push([start, end]);
          j += 2;
        } else {
          chars.add(inner[j]!);
        }
      }
      tokens.push({ kind: "class", negated, chars, ranges });
      i = close;
    } else {
      tokens.push({ kind: "literal", char: ch });
    }
    i += 1;
  }
  return tokens;
}

function matchSimpleGlob(tokens: GlobToken[], target: string): boolean {
  const lower = target.toLowerCase();
  const m = lower.length;
  let prev = new Uint8Array(m + 1);
  let next = new Uint8Array(m + 1);
  prev[0] = 1;

  for (const token of tokens) {
    next.fill(0);
    if (token.kind === "star") {
      for (let j = 0; j <= m; j += 1) {
        if (prev[j] === 1 || (j > 0 && next[j - 1] === 1 && lower[j - 1] !== "/")) {
          next[j] = 1;
        }
      }
    } else if (token.kind === "qmark") {
      for (let j = 1; j <= m; j += 1) {
        if (prev[j - 1] === 1 && lower[j - 1] !== "/") next[j] = 1;
      }
    } else if (token.kind === "literal") {
      for (let j = 1; j <= m; j += 1) {
        if (prev[j - 1] === 1 && lower[j - 1] === token.char) next[j] = 1;
      }
    } else {
      for (let j = 1; j <= m; j += 1) {
        if (prev[j - 1] !== 1) continue;
        const ch = lower[j - 1]!;
        let matched = token.chars.has(ch);
        if (!matched && token.ranges.length > 0) {
          const code = ch.charCodeAt(0);
          for (const [start, end] of token.ranges) {
            if (code >= start && code <= end) {
              matched = true;
              break;
            }
          }
        }
        if (token.negated ? !matched : matched) next[j] = 1;
      }
    }
    const swap = prev;
    prev = next;
    next = swap;
  }
  return prev[m] === 1;
}

function globCouldMatchSensitivePath(rawGlob: string): boolean {
  const cleaned = rawGlob.replace(/^~/, "/root").replace(/\/+/g, "/");
  // Recursive globs or brace expansions on paths can reach arbitrary sensitive files.
  if (cleaned.includes("**") || /[{}]/.test(cleaned)) return true;
  const matcher = parseSimpleGlob(cleaned.startsWith("/") ? cleaned : `/${cleaned}`);
  if (!matcher) return true;
  if (CANONICAL_SENSITIVE_PROBE_PATHS.some((probe) => matchSimpleGlob(matcher, probe))) return true;
  // Also test bare or relative filename globs (e.g. `.en?`, `id_*`, `*.pe?`)
  if (!cleaned.startsWith("/")) {
    const basePattern = cleaned.split("/").at(-1) ?? cleaned;
    const baseMatcher = parseSimpleGlob(basePattern);
    if (!baseMatcher) return true;
    // Only flag relative/filename globs that specifically match a sensitive filename
    // without also matching a plain benign log filename like `access.log`.
    if (
      !matchSimpleGlob(baseMatcher, "access.log") &&
      !matchSimpleGlob(baseMatcher, "app.txt") &&
      CANONICAL_SENSITIVE_PROBE_NAMES.some((name) => matchSimpleGlob(baseMatcher, name))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Unquote POSIX shell words from a command string so quoted/escaped paths like
 * `/etc/'sh'adow` or `/etc/sh\adow` are inspected as bash actually sees them.
 */
function extractUnquotedShellWords(command: string) {
  const words: Array<{ value: string; shellPattern: string; hasUnquotedGlobOrBrace: boolean; programPattern: boolean }> = [];
  let current = "";
  let shellPattern = "";
  let hasUnquotedGlobOrBrace = false;
  let inToken = false;
  let inSingle = false;
  let inDouble = false;
  let nextIsPattern = false;
  const finishWord = () => {
    if (!inToken) return;
    // These options interpret the next argument as a filename pattern even when the shell does not.
    words.push({ value: current, shellPattern, hasUnquotedGlobOrBrace, programPattern: nextIsPattern || /^(?:--(?:include|glob|iglob)=|-g.)/.test(current) });
    nextIsPattern = /^(?:-i?(?:name|path|wholename|lname)|--(?:include|glob|iglob)|-g)$/.test(current);
    current = shellPattern = "";
    hasUnquotedGlobOrBrace = inToken = false;
  };
  const literal = (ch: string) => {
    current += ch;
    // No canonical probe contains a literal wildcard. Preserve its position without letting
    // a quoted ** or brace activate the recursive/brace shortcut in a partly unquoted word.
    shellPattern += /[*?[\]{}]/.test(ch) ? "\0" : ch;
  };
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        literal(ch);
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < command.length && /["\\$`\n]/.test(command[i + 1]!)) {
        if (command[i + 1] !== "\n") literal(command[i + 1]!);
        i += 2;
        continue;
      } else {
        literal(ch);
      }
      i += 1;
      continue;
    }
    if (ch === "'" ) {
      inSingle = true;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      if (command[i + 1] !== "\n") { literal(command[i + 1]!); inToken = true; }
      i += 2;
      continue;
    }
    if (/[\s;&|<>()]/.test(ch)) {
      finishWord();
      if (/[;&|<>()\n]/.test(ch)) nextIsPattern = false;
      i += 1;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "[" || ch === "{") hasUnquotedGlobOrBrace = true;
    current += ch;
    shellPattern += ch;
    inToken = true;
    i += 1;
  }
  finishWord();
  return words;
}

/**
 * Returns true if the given POSIX or Windows remote path points to a sensitive
 * credential store, password hash, private key, or pseudo-filesystem.
 */
export function isSensitiveRemotePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;

  // Windows-style paths (drive letter or backslashes)
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.includes("\\")) {
    const normalizedSlashes = trimmed.replace(/\//g, "\\").replace(/\\+/g, "\\");
    const driveMatch = /^([a-zA-Z]:)(.*)$/.exec(normalizedSlashes);
    const winSegments = collapsePathSegments((driveMatch ? driveMatch[2]! : normalizedSlashes).split("\\"));
    const winNormalized = driveMatch ? `${driveMatch[1]}\\${winSegments.join("\\")}` : winSegments.join("\\");
    if (WINDOWS_SENSITIVE_PATHS.test(winNormalized)) return true;
    const lowerSegments = winSegments.map((s) => s.toLowerCase());
    if (lowerSegments.some((segment) => SENSITIVE_PATH_SEGMENTS.has(segment))) return true;
    const winName = winSegments.at(-1) ?? "";
    return SENSITIVE_FILE_NAMES.test(winName);
  }

  const segments = collapsePathSegments(trimmed.split("/"));
  const normalized = `/${segments.join("/")}`;
  if (PSEUDO_FILESYSTEM_ROOTS.test(normalized)) return true;
  if (SENSITIVE_SYSTEM_PATHS.test(normalized)) return true;
  if (
    segments.some(
      (segment, index) =>
        SENSITIVE_PATH_SEGMENTS.has(segment) ||
        SENSITIVE_PATH_SEGMENTS.has(`${segment}/${segments[index + 1] ?? ""}`),
    )
  ) {
    return true;
  }
  const name = segments.at(-1) ?? "";
  return SENSITIVE_FILE_NAMES.test(name);
}

const RAW_DRIVE_PATH = /[a-zA-Z]:[\\/].+/;
const RAW_ENV_TOKEN = /\.env(?:\.[A-Za-z0-9._-]+)?/i;

function checkRawChunkForSensitivePath(chunk: string): boolean {
  const cleaned = chunk.replace(/^~/, "/root").replace(/[),;:'"`]+$/, "");
  if (cleaned && isSensitiveRemotePath(cleaned)) return true;

  // Embedded Windows drive path (e.g. `foo=C:\Windows\System32\config\SAM` or `(C:\...)`)
  const drive = RAW_DRIVE_PATH.exec(chunk);
  if (drive) {
    const driveCleaned = drive[0].replace(/[),;:'"`]+$/, "");
    if (isSensitiveRemotePath(driveCleaned)) return true;
  }

  // Embedded `~/` home path
  const homeIdx = chunk.indexOf("~/");
  if (homeIdx !== -1) {
    const homeCleaned = `/root${chunk.slice(homeIdx + 1)}`.replace(/[),;:'"`]+$/, "");
    if (isSensitiveRemotePath(homeCleaned)) return true;
  }

  // Embedded POSIX path starting at `/` or `.dotdir/` (e.g. `--file=/etc/shadow`, `(.ssh/id_rsa)`)
  const slashIdx = chunk.indexOf("/");
  if (slashIdx !== -1) {
    const absCleaned = chunk.slice(slashIdx).replace(/[),;:'"`]+$/, "");
    if (isSensitiveRemotePath(absCleaned)) return true;
    // Walk backward across `[a-zA-Z0-9._-]` to catch `.ssh/id_rsa`, `.aws/credentials`, etc.
    let start = slashIdx;
    while (start > 0 && /[a-zA-Z0-9._-]/.test(chunk[start - 1]!)) start -= 1;
    if (start < slashIdx && chunk[start] === ".") {
      const relCleaned = chunk.slice(start).replace(/[),;:'"`]+$/, "");
      if (isSensitiveRemotePath(relCleaned)) return true;
    }
  }

  // Embedded `.env` or `.env.*` token (e.g. `cat(.env.production)`)
  const envMatch = RAW_ENV_TOKEN.exec(chunk);
  if (envMatch && isSensitiveRemotePath(envMatch[0])) return true;

  return false;
}

/**
 * Scan arbitrary shell command text for embedded references to sensitive paths,
 * including POSIX-quoted/escaped variants and wildcard globs (`/etc/shado?`,
 * `/etc/[s]hadow`, `/root/.ss?/id_<star>`, `/<star>/shadow`, `/tmp/../etc/shadow`).
 */
export function commandMentionsSensitivePath(command: string, operatingSystem = "LINUX"): boolean {
  // 1. Check raw path-like chunks linearly (avoids quadratic `[^\s]+` regex backtracking).
  const seenRaw = new Set<string>();
  for (const chunk of command.split(/[\s'"`;&|<>]+/)) {
    if (!chunk || seenRaw.has(chunk)) continue;
    seenRaw.add(chunk);
    if (checkRawChunkForSensitivePath(chunk)) return true;
  }
  // 2. Check POSIX-unquoted words (catches `/etc/'sh'adow`, `/etc/sh\adow`, `flag=/etc/shadow`, and glob patterns)
  const seenLiterals = new Set<string>();
  const seenGlobs = new Set<string>();
  // PowerShell cmdlets can interpret wildcards even when the argument is quoted.
  const windows = operatingSystem.toUpperCase() === "WINDOWS";
  for (const { value, shellPattern, hasUnquotedGlobOrBrace, programPattern } of extractUnquotedShellWords(command)) {
    const equals = value.indexOf("=");
    const offsets = equals >= 0 ? [0, equals + 1] : programPattern && value.startsWith("-g") && value.length > 2 ? [0, 2] : [0];
    for (const offset of offsets) {
      const cleaned = value.slice(offset).trim().replace(/^~/, "/root").replace(/[),;]+$/, "");
      if (!cleaned) continue;
      if (!seenLiterals.has(cleaned)) {
        seenLiterals.add(cleaned);
        if (isSensitiveRemotePath(cleaned)) return true;
      }
      if (hasUnquotedGlobOrBrace || windows || programPattern) {
        const pattern = windows || programPattern ? cleaned : shellPattern.slice(offset).trim().replace(/[),;]+$/, "");
        if (/[*?[\]{}]/.test(pattern) && !seenGlobs.has(pattern)) {
          seenGlobs.add(pattern);
          if (globCouldMatchSensitivePath(pattern)) return true;
        }
      }
    }
  }
  return false;
}
