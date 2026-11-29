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

/**
 * Convert a single POSIX glob pattern (no nested quantifiers) into a RegExp
 * matching one path string so `/etc/shado?`, `/etc/[s]hadow`, `/<star>/shadow`,
 * and `/root/.ss?/id_<star>` are detected without false-positiving on `/var/log/<star>.log`.
 */
function compileSimpleGlob(pattern: string): RegExp | null {
  if (pattern.length > 256) return null;
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      // Collapse consecutive `*` so no catastrophic backtracking can happen.
      while (pattern[i + 1] === "*") i += 1;
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close === -1) return null;
      let inner = pattern.slice(i + 1, close);
      if (inner.startsWith("!")) inner = "^" + inner.slice(1);
      regex += `[${inner.replace(/\\/g, "\\\\")}]`;
      i = close;
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    i += 1;
  }
  regex += "$";
  try {
    return new RegExp(regex, "i");
  } catch {
    return null;
  }
}

function globCouldMatchSensitivePath(rawGlob: string): boolean {
  const cleaned = rawGlob.replace(/^~/, "/root").replace(/\/+/g, "/");
  // Recursive globs or brace expansions on paths can reach arbitrary sensitive files.
  if (cleaned.includes("**") || /[{}]/.test(cleaned)) return true;
  const matcher = compileSimpleGlob(cleaned.startsWith("/") ? cleaned : `/${cleaned}`);
  if (!matcher) return true;
  if (CANONICAL_SENSITIVE_PROBE_PATHS.some((probe) => matcher.test(probe))) return true;
  // Also test bare or relative filename globs (e.g. `.en?`, `id_*`, `*.pe?`)
  if (!cleaned.startsWith("/")) {
    const basePattern = cleaned.split("/").at(-1) ?? cleaned;
    const baseMatcher = compileSimpleGlob(basePattern);
    if (!baseMatcher) return true;
    // Only flag relative/filename globs that specifically match a sensitive filename
    // without also matching a plain benign log filename like `access.log`.
    if (
      !baseMatcher.test("access.log") &&
      !baseMatcher.test("app.txt") &&
      CANONICAL_SENSITIVE_PROBE_NAMES.some((name) => baseMatcher.test(name))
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
function extractUnquotedShellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let inToken = false;
  let inSingle = false;
  let inDouble = false;
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < command.length) {
        current += command[i + 1]!;
        i += 2;
        continue;
      } else {
        current += ch;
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
      current += command[i + 1]!;
      inToken = true;
      i += 2;
      continue;
    }
    if (/[\s;&|<>()]/.test(ch)) {
      if (inToken) {
        words.push(current);
        current = "";
        inToken = false;
      }
      i += 1;
      continue;
    }
    current += ch;
    inToken = true;
    i += 1;
  }
  if (inToken) words.push(current);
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

/**
 * Scan arbitrary shell command text for embedded references to sensitive paths,
 * including POSIX-quoted/escaped variants and wildcard globs (`/etc/shado?`,
 * `/etc/[s]hadow`, `/root/.ss?/id_<star>`, `/<star>/shadow`, `/tmp/../etc/shadow`).
 */
export function commandMentionsSensitivePath(command: string): boolean {
  // 1. Check raw path-like substrings (covers Windows paths with backslashes & flag=path)
  const rawTokens = command.match(/(?:[a-zA-Z]:[\\/][^\s'"`;&|<>]+|~\/[^\s'"`;&|<>]+|\/[^\s'"`;&|<>]+|\.[a-zA-Z0-9._-]+\/[^\s'"`;&|<>]+|[^\s'"`;&|<>]+\.(?:pem|key|p12|pfx|jks|keystore|kdbx|tfstate|tfvars|env)|\.env(?:\.[A-Za-z0-9._-]+)?)/gi);
  if (rawTokens) {
    for (const token of rawTokens) {
      const cleaned = token.replace(/^~/, "/root").replace(/[),;:'"`]+$/, "");
      if (isSensitiveRemotePath(cleaned)) return true;
    }
  }
  // 2. Check POSIX-unquoted words (catches `/etc/'sh'adow`, `/etc/sh\adow`, `flag=/etc/shadow`, and glob patterns)
  for (const rawWord of extractUnquotedShellWords(command)) {
    const candidates = rawWord.includes("=") ? [rawWord, rawWord.slice(rawWord.indexOf("=") + 1)] : [rawWord];
    for (const candidate of candidates) {
      const cleaned = candidate.trim().replace(/^~/, "/root").replace(/[),;]+$/, "");
      if (!cleaned) continue;
      if (isSensitiveRemotePath(cleaned)) return true;
      if (/[*?[\]{}]/.test(cleaned) && globCouldMatchSensitivePath(cleaned)) return true;
    }
  }
  return false;
}
