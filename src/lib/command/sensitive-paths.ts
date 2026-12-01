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
  "*.env.*",
  ".env~",
  "*.env~",
  ".envrc",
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
  // Windows targets, drive removed: PowerShell expands wildcards in every path component.
  "/windows/system32/config/sam",
  "/windows/ntds/ntds.dit",
  "/windows/system32/inetsrv/config/applicationhost.config",
  "/inetpub/wwwroot/web.config",
  "/programdata/ssh/ssh_host_ed25519_key",
  "/programdata/vcontrolhub/agent.json",
  "/users/user/.ssh/id_rsa",
  "/users/user/.ssh/id_ed25519",
  "/users/user/.aws/credentials",
  "/users/user/.kube/config",
  "/users/user/.docker/config.json",
  "/users/user/.azure/credentials",
  "/users/user/.azure/accesstokens.json",
  "/users/user/.azure/msal_token_cache.json",
  "/users/user/appdata/roaming/gcloud/credentials.db",
  "/users/user/appdata/roaming/gcloud/application_default_credentials.json",
  "/users/user/appdata/local/gcloud/credentials.db",
  "/users/user/appdata/roaming/microsoft/credentials/blob",
  "/users/user/appdata/roaming/microsoft/protect/blob",
  "/users/user/appdata/roaming/microsoft/windows/powershell/psreadline/consolehost_history.txt",
];

/** Directories whose every member is sensitive: a glob reaching any file below one of them counts. */
const CANONICAL_SENSITIVE_DIRECTORY_PROBES = [
  "/etc/sudoers.d",
  "/etc/wireguard",
  "/opt/vcontrolhub-agent",
  "/var/backups/vcontrolhub-config",
  "/run/secrets",
  "/proc/1",
  "/proc/self",
  "/programdata/vcontrolhub",
  "/windows/ntds",
];

/** Glob segments that also match an ordinary directory name are too broad to single out a credential store. */
const BENIGN_DIRECTORY_PROBE_NAMES = ["app", "log", "logs", "data"];

const CANONICAL_SENSITIVE_PROBE_NAMES = [
  "shadow",
  "gshadow",
  "sudoers",
  ".env",
  ".env.local",
  ".env.production",
  ".env~",
  ".envrc",
  "app.env",
  "app.env.local",
  "app.env.bak",
  "app.env~",
  ".netrc",
  ".pgpass",
  ".my.cnf",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".htpasswd",
  ".vault-token",
  "id_rsa",
  "id_rsa.bak",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "server.pem",
  "server.key",
  "client.pfx",
  "client.p12",
  "trust.jks",
  "app.keystore",
  "vault.kdbx",
  "remote.rdp",
  "terraform.tfstate",
  "terraform.tfstate.backup",
  "secrets.tfvars",
  ".bash_history",
  ".zsh_history",
  ".mysql_history",
  ".psql_history",
  ".python_history",
  "agent.py",
  "vcontrolhub-direct.env",
  "ssh_host_ed25519_key",
  "consolehost_history.txt",
];

/** An SSH host private key, wherever it was copied (the `.pub` half stays readable). */
const SSH_HOST_PRIVATE_KEY_NAME = /^ssh_host_[^/\\]*_key$/i;

/**
 * An 8.3 short name (`PROGRA~3`, `VCONTR~1`). Windows resolves it to a long
 * name this matcher cannot see, so a path that uses one fails closed.
 */
const WINDOWS_SHORT_NAME_ALIAS = /^[^\s.~\\/]{1,6}~\d{1,6}(?:\.[^\s.\\/]{0,3})?$/;

/** Win32 drops trailing dots and spaces from a path component (`ssh.` opens `ssh`). */
function win32Segment(segment: string): string {
  return segment === "." || segment === ".." ? segment : segment.replace(/[. ]+$/, "");
}

function hasSensitiveSegment(segments: string[], checkShortNames = false): boolean {
  const lower = segments.map((segment) => segment.toLowerCase());
  return lower.some(
    (segment, index) =>
      SENSITIVE_PATH_SEGMENTS.has(segment) ||
      SENSITIVE_PATH_SEGMENTS.has(`${segment}/${lower[index + 1] ?? ""}`) ||
      (checkShortNames && WINDOWS_SHORT_NAME_ALIAS.test(segment)),
  );
}

function isSensitiveFileName(name: string): boolean {
  return SENSITIVE_FILE_NAMES.test(name) || SSH_HOST_PRIVATE_KEY_NAME.test(name);
}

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

function tokenMatchesChar(token: Exclude<GlobToken, { kind: "star" }>, code: number): boolean {
  if (token.kind === "qmark") return true;
  if (token.kind === "literal") return token.char.charCodeAt(0) === code;
  let matched = token.chars.has(String.fromCharCode(code));
  if (!matched) {
    for (const [lo, hi] of token.ranges) {
      if (code >= lo && code <= hi) {
        matched = true;
        break;
      }
    }
  }
  return token.negated ? !matched : matched;
}

function singleCharTokensOverlap(
  a: Exclude<GlobToken, { kind: "star" }>,
  b: Exclude<GlobToken, { kind: "star" }>,
): boolean {
  if (a.kind === "qmark" || b.kind === "qmark") return true;
  if (a.kind === "literal") return tokenMatchesChar(b, a.char.charCodeAt(0));
  if (b.kind === "literal") return tokenMatchesChar(a, b.char.charCodeAt(0));
  for (let code = 0x20; code <= 0x7e; code += 1) {
    if (code === 0x2f || code === 0x5c) continue;
    if (tokenMatchesChar(a, code) && tokenMatchesChar(b, code)) return true;
  }
  return false;
}

/** O(|a| * |b|) DP deciding whether two filename globs have a non-empty intersection. */
function globsCanIntersect(a: GlobToken[], b: GlobToken[]): boolean {
  const n = a.length;
  const m = b.length;
  const dp: Uint8Array[] = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));
  dp[0]![0] = 1;
  for (let i = 0; i <= n; i += 1) {
    for (let j = 0; j <= m; j += 1) {
      if (!dp[i]![j]) continue;
      const ta = i < n ? a[i]! : null;
      const tb = j < m ? b[j]! : null;
      if (ta?.kind === "star") {
        dp[i + 1]![j] = 1;
        if (tb && tb.kind !== "star") dp[i]![j + 1] = 1;
      }
      if (tb?.kind === "star") {
        dp[i]![j + 1] = 1;
        if (ta && ta.kind !== "star") dp[i + 1]![j] = 1;
      }
      if (ta && tb && ta.kind !== "star" && tb.kind !== "star") {
        if (singleCharTokensOverlap(ta, tb)) dp[i + 1]![j + 1] = 1;
      }
    }
  }
  return dp[n]![m] === 1;
}

/**
 * Policy globs with a concrete sensitive suffix/name (excludes trailing-`*`
 * globs like `.env.*` that would otherwise intersect generic `*.json` globs).
 */
const CONCRETE_SENSITIVE_FILE_GLOB_TOKENS: GlobToken[][] = [
  ...SENSITIVE_FILE_GLOBS.filter((glob) => !glob.endsWith(".*")),
  "ssh_host_*_key",
]
  .map((glob) => parseSimpleGlob(glob))
  .filter((tokens): tokens is GlobToken[] => tokens !== null);

function globCouldMatchSensitivePath(rawGlob: string): boolean {
  const cleaned = rawGlob.replace(/^~/, "/root").replace(/\/+/g, "/");
  // Recursive globs or brace expansions on paths can reach arbitrary sensitive files.
  if (cleaned.includes("**") || /[{}]/.test(cleaned)) return true;
  const absolute = cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
  const collapsed = `/${collapsePathSegments(absolute.split("/")).join("/")}`;
  const roots = collapsed !== absolute ? [absolute, collapsed] : [absolute];
  const probePatterns = [...roots];
  // Rewrite Windows user folder names (`/users/Administrator/...` or `/users/Administrato?/...`)
  // so PowerShell wildcard paths under any username (literal or wildcarded) match the canonical probes.
  // (POSIX `*` does not expand leading dotfiles, so `/home/bob/*` stays benign.)
  for (const root of roots) {
    const winUserMatch = /^\/users\/([^/]+)(\/.*)$/i.exec(root);
    if (winUserMatch) {
      probePatterns.push(`/users/user${winUserMatch[2]!}`);
    }
  }
  for (const candidate of probePatterns) {
    const matcher = parseSimpleGlob(candidate);
    if (!matcher) return true;
    if (CANONICAL_SENSITIVE_PROBE_PATHS.some((probe) => matchSimpleGlob(matcher, probe))) return true;
  }
  // The canonical probes name one user and one application directory. The same
  // credential store under another home or app root (`/home/bob/.ss?/id_rs?`,
  // `/opt/app/*.pe?`) is recognized by its directory and file names instead.
  const segments = absolute.split("/").slice(1);
  for (let length = 1; length < segments.length; length += 1) {
    const prefix = parseSimpleGlob(`/${segments.slice(0, length).join("/")}`);
    if (!prefix) return true;
    if (CANONICAL_SENSITIVE_DIRECTORY_PROBES.some((probe) => matchSimpleGlob(prefix, probe))) return true;
  }
  for (const [index, segment] of segments.entries()) {
    if (!/[*?[\]]/.test(segment)) continue;
    const segmentMatcher = parseSimpleGlob(segment);
    if (!segmentMatcher) return true;
    if (BENIGN_DIRECTORY_PROBE_NAMES.some((name) => matchSimpleGlob(segmentMatcher, name))) continue;
    const next = segments[index + 1];
    const previous = segments[index - 1];
    for (const store of SENSITIVE_PATH_SEGMENTS) {
      const [first, second] = store.split("/") as [string, string | undefined];
      if (second === undefined) {
        if (matchSimpleGlob(segmentMatcher, first)) return true;
        continue;
      }
      // Two-component stores (`.config/gcloud`, `run/secrets`): the glob may sit on either side.
      const firstMatcher = index > 0 ? parseSimpleGlob(previous!) : null;
      const nextMatcher = next !== undefined ? parseSimpleGlob(next) : null;
      if (matchSimpleGlob(segmentMatcher, first) && nextMatcher && matchSimpleGlob(nextMatcher, second)) return true;
      if (matchSimpleGlob(segmentMatcher, second) && firstMatcher && matchSimpleGlob(firstMatcher, first)) return true;
    }
  }
  // File name globs anywhere (e.g. `.en?`, `id_*`, `*.pe?`, `client.pf?`, `/home/bob/.bash_histor?`)
  const basePattern = segments.at(-1) ?? cleaned;
  const baseMatcher = parseSimpleGlob(basePattern);
  if (!baseMatcher) return true;
  // Only flag filename globs that specifically match a sensitive filename
  // without also matching a plain benign log filename like `access.log`.
  if (matchSimpleGlob(baseMatcher, "access.log") || matchSimpleGlob(baseMatcher, "app.txt")) {
    return false;
  }
  if (CANONICAL_SENSITIVE_PROBE_NAMES.some((name) => matchSimpleGlob(baseMatcher, name))) {
    return true;
  }
  // A pattern ending in `*` (like `report-*` or `export-2026-*`) matches arbitrary
  // extensions, so only test policy-extension intersection when the suffix is bounded.
  if (baseMatcher.at(-1)?.kind === "star") return false;
  return CONCRETE_SENSITIVE_FILE_GLOB_TOKENS.some((policyTokens) => globsCanIntersect(baseMatcher, policyTokens));
}

/**
 * PowerShell expands `*`, `?` and `[...]` in each component of a path argument
 * whatever its quoting, and the POSIX word reader treats the backslash
 * separators as escapes. Present each Windows path as a drive-less `/` glob.
 */
function windowsGlobCandidates(chunk: string): string[] {
  const forward = chunk.replace(/\\/g, "/");
  const candidates = new Set<string>();
  const add = (value: string) => {
    const rooted = value
      .replace(/^\/\/[?.]\//, "")
      .replace(/^\/\/[^/]+\/[a-z]\$(?=\/|$)/i, "")
      .replace(/^[^/:]{1,4}:(?=\/)/, "");
    if (rooted) candidates.add(rooted.split("/").map(win32Segment).join("/"));
  };
  add(forward);
  // `-Path:C:\...` or `-LiteralPath=C:\...`
  const parameter = /^-[a-z]+[:=](.+)$/i.exec(forward);
  if (parameter) add(parameter[1]!);
  const drive = /[a-z?*[\]]:\/.*$/i.exec(forward);
  if (drive) add(drive[0]);
  return [...candidates];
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
export function isSensitiveRemotePath(rawPath: string, operatingSystem = "LINUX"): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const windowsOs = operatingSystem.toUpperCase() === "WINDOWS";

  // Windows-style paths (drive letter or backslashes)
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.includes("\\")) {
    let normalizedSlashes = trimmed.replace(/\//g, "\\").replace(/^\\\\[?.]\\/, "");
    // Administrative share of a local drive: \\host\c$\Windows\...
    const adminShare = /^\\\\[^\\]+\\([a-zA-Z])\$(?:\\|$)(.*)$/.exec(normalizedSlashes);
    if (adminShare) normalizedSlashes = `${adminShare[1]}:\\${adminShare[2]}`;
    normalizedSlashes = normalizedSlashes.replace(/\\+/g, "\\");
    const driveMatch = /^([a-zA-Z]:)(.*)$/.exec(normalizedSlashes);
    const winSegments = collapsePathSegments((driveMatch ? driveMatch[2]! : normalizedSlashes).split("\\").map(win32Segment));
    // A rooted (`\ProgramData\...`) or relative (`..\..\ProgramData\...`) path
    // names the same file on the system drive.
    const winNormalized = `${driveMatch ? driveMatch[1] : "c:"}\\${winSegments.join("\\")}`;
    if (WINDOWS_SENSITIVE_PATHS.test(winNormalized)) return true;
    if (hasSensitiveSegment(winSegments, true)) return true;
    return isSensitiveFileName(winSegments.at(-1) ?? "");
  }

  const segments = collapsePathSegments(trimmed.split("/"));
  const normalized = `/${segments.join("/")}`;
  if (PSEUDO_FILESYSTEM_ROOTS.test(normalized)) return true;
  if (SENSITIVE_SYSTEM_PATHS.test(normalized)) return true;
  if (hasSensitiveSegment(segments, windowsOs)) return true;
  // PowerShell and Win32 accept `/` as a separator, rooted at the current drive.
  const winSegments = collapsePathSegments(segments.map(win32Segment));
  const drive = /^[a-zA-Z]:$/.test(winSegments[0] ?? "") ? winSegments.shift()! : "c:";
  if (WINDOWS_SENSITIVE_PATHS.test(`${drive}\\${winSegments.join("\\")}`)) return true;
  return isSensitiveFileName(segments.at(-1) ?? "");
}

const RAW_DRIVE_PATH = /[a-zA-Z]:[\\/].+/;
const RAW_EMBEDDED_FILENAME = /(?:^|[/\\(=,:])([A-Za-z0-9._-]*\.env(?![A-Za-z0-9_-])[^\s),;:'"`]*|\.envrc)(?=$|[),;:'"`])/i;

function checkRawChunkForSensitivePath(chunk: string, operatingSystem: string): boolean {
  const cleaned = chunk.replace(/^~/, "/root").replace(/[),;:'"`]+$/, "");
  if (cleaned && isSensitiveRemotePath(cleaned, operatingSystem)) return true;

  // Embedded Windows drive path (e.g. `foo=C:\Windows\System32\config\SAM` or `(C:\...)`)
  const drive = RAW_DRIVE_PATH.exec(chunk);
  if (drive) {
    const driveCleaned = drive[0].replace(/[),;:'"`]+$/, "");
    if (isSensitiveRemotePath(driveCleaned, operatingSystem)) return true;
  }

  // Embedded `~/` home path
  const homeIdx = chunk.indexOf("~/");
  if (homeIdx !== -1) {
    const homeCleaned = `/root${chunk.slice(homeIdx + 1)}`.replace(/[),;:'"`]+$/, "");
    if (isSensitiveRemotePath(homeCleaned, operatingSystem)) return true;
  }

  // Embedded POSIX path starting at `/` or `.dotdir/` (e.g. `--file=/etc/shadow`, `(.ssh/id_rsa)`)
  const slashIdx = chunk.indexOf("/");
  if (slashIdx !== -1) {
    const absCleaned = chunk.slice(slashIdx).replace(/[),;:'"`]+$/, "");
    if (isSensitiveRemotePath(absCleaned, operatingSystem)) return true;
    // Walk backward across `[a-zA-Z0-9._-]` to catch `.ssh/id_rsa`, `.aws/credentials`, etc.
    let start = slashIdx;
    while (start > 0 && /[a-zA-Z0-9._-]/.test(chunk[start - 1]!)) start -= 1;
    if (start < slashIdx && chunk[start] === ".") {
      const relCleaned = chunk.slice(start).replace(/[),;:'"`]+$/, "");
      if (isSensitiveRemotePath(relCleaned, operatingSystem)) return true;
    }
  }

  // Embedded `.env`, `.env.*`, `*.env`, `*.env.*`, `.env~`, `*.env~`, or `.envrc` filename
  // without mistaking substrings like `notes.envelope` for `.env`.
  const envMatch = RAW_EMBEDDED_FILENAME.exec(chunk);
  if (envMatch && isSensitiveRemotePath(envMatch[1]!, operatingSystem)) return true;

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
    if (checkRawChunkForSensitivePath(chunk, operatingSystem)) return true;
  }
  // PowerShell cmdlets can interpret wildcards even when the argument is quoted.
  const windows = operatingSystem.toUpperCase() === "WINDOWS";
  if (windows) {
    for (const chunk of seenRaw) {
      if (!/[*?[]/.test(chunk)) continue;
      if (windowsGlobCandidates(chunk).some(globCouldMatchSensitivePath)) return true;
    }
  }
  // 2. Check POSIX-unquoted words (catches `/etc/'sh'adow`, `/etc/sh\adow`, `flag=/etc/shadow`, and glob patterns)
  const seenLiterals = new Set<string>();
  const seenGlobs = new Set<string>();
  for (const { value, shellPattern, hasUnquotedGlobOrBrace, programPattern } of extractUnquotedShellWords(command)) {
    const equals = value.indexOf("=");
    const offsets = equals >= 0 ? [0, equals + 1] : programPattern && value.startsWith("-g") && value.length > 2 ? [0, 2] : [0];
    for (const offset of offsets) {
      const cleaned = value.slice(offset).trim().replace(/^~/, "/root").replace(/[),;]+$/, "");
      if (!cleaned) continue;
      if (!seenLiterals.has(cleaned)) {
        seenLiterals.add(cleaned);
        if (isSensitiveRemotePath(cleaned, operatingSystem)) return true;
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
