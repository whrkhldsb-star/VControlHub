/**
 * Shared sensitive remote-path matcher used by both AI read tools and the
 * command risk classifier (POSIX + Windows paths).
 *
 * Pure, so client previews and server services can share it.
 */

import { expandBraces, globsCanIntersect, matchSimpleGlob, parseSimpleGlob, type GlobToken } from "./glob-match";
import { extractUnquotedShellWords } from "./posix-shell";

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
  // Where command-line tools and browsers keep what they sign in with.
  ".codex/auth.json",
  "gh/hosts.yml",
  "composer/auth.json",
  "network/cookies",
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
  // Written once by an installer.
  "initialadminpassword",
  "initial_root_password",
  "unattend.xml",
  "autounattend.xml",
  "debian.cnf",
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
  /^\/(?:etc\/(?:shadow|gshadow|shadow-|gshadow-|ssl\/private|sudoers(?:\.d(?:\/.*)?)?|ssh\/ssh_host_[^/]*_key|vcontrolhub-direct\.env|master\.passwd|kubernetes\/admin\.conf|rancher\/k3s\/k3s\.yaml|wireguard\/[^/]+\.conf)|var\/lib\/rancher\/k3s\/server\/(?:node-)?token|opt\/vcontrolhub-agent(?:\/.*)?|var\/lib\/docker\/containers\/[^/]+\/config\.v2\.json|var\/backups\/vcontrolhub-config(?:\/.*)?|run\/secrets(?:\/.*)?|dev(?:\/.*)?|proc\/(?:kcore|\d+\/(?:mem|environ|maps)))$/;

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
  "/programdata/ssh/ssh_host_ed25519_key",
  "/programdata/vcontrolhub/agent.json",
  // `C:\\Program Files\\…` is looked at from its last space on.
  "/files/vcontrolhub/agent.json",
  "/etc/vcontrolhub/agent.json",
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
/** The same for file names: `*.log`, `*.*`, `*.bak`. */
const BENIGN_FILE_PROBE_NAMES = ["access.log", "app.txt", "site.bak", "site.backup"];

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

/** What this platform's own Agent signs in with, in its folder wherever that was installed. */
const AGENT_CREDENTIAL = /^(?:file-)?agent\.json/;

function hasSensitiveSegment(segments: string[], checkShortNames = false): boolean {
  const lower = segments.map((segment) => segment.toLowerCase());
  return lower.some(
    (segment, index) =>
      SENSITIVE_PATH_SEGMENTS.has(segment) ||
      SENSITIVE_PATH_SEGMENTS.has(`${segment}/${lower[index + 1] ?? ""}`) ||
      (segment === "vcontrolhub" && AGENT_CREDENTIAL.test(lower[index + 1] ?? "")) ||
      (checkShortNames && WINDOWS_SHORT_NAME_ALIAS.test(segment)),
  );
}

/** What Claude Code, rclone, Chromium and Firefox sign in with. Named in full only: `*.json` and `*.conf` are everyday patterns. */
const SIGN_IN_STORE = /^(?:\.credentials\.json|rclone\.conf|login data|logins\.json|key4\.db)$/i;

function isSensitiveFileName(name: string): boolean {
  // The template a project commits next to its real .env, and the certificates a server shows to everybody. A plain
  // `cert.pem` often carries its private key as well.
  if (/^\.env\.(?:example|sample|template|dist)$|^(?:.*[-_.])?(?:(?:full)?chain|ca|cacert|ca-bundle|dhparams?)\d*\.pem$/i.test(name)) return false;
  return SENSITIVE_FILE_NAMES.test(name) || SSH_HOST_PRIVATE_KEY_NAME.test(name) || SIGN_IN_STORE.test(name);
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
  // A recursive glob can reach arbitrary sensitive files, unless its last part keeps to one kind of file.
  if (cleaned.includes("**") && !/\/\*\.\w+$/.test(cleaned)) return true;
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
    const benign = index === segments.length - 1 ? [...BENIGN_DIRECTORY_PROBE_NAMES, ...BENIGN_FILE_PROBE_NAMES] : BENIGN_DIRECTORY_PROBE_NAMES;
    if (benign.some((name) => matchSimpleGlob(segmentMatcher, name))) continue;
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
  // Only flag filename globs that specifically match a sensitive filename.
  if (BENIGN_FILE_PROBE_NAMES.some((name) => matchSimpleGlob(baseMatcher, name))) return false;
  // A pattern ending in `*` (`report-*`, `server*`) takes ordinary names as well: only a hidden file and an SSH key
  // are told by how their name begins.
  const openEnded = baseMatcher.at(-1)?.kind === "star";
  if (CANONICAL_SENSITIVE_PROBE_NAMES.some((name) => (!openEnded || /^(?:\.|id_)/.test(name)) && matchSimpleGlob(baseMatcher, name))) return true;
  if (openEnded) return false;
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
  // Certbot keeps the key of a certificate in a file of its own.
  if (/^\/etc\/letsencrypt\/(?:live|archive)\/[^/]+\/cert\d*\.pem$/.test(normalized)) return false;
  // A single word is a file name at most: `dev` in `ip addr add … dev eth0` is no directory.
  if (trimmed.includes("/") && (PSEUDO_FILESYSTEM_ROOTS.test(normalized) || SENSITIVE_SYSTEM_PATHS.test(normalized))) return true;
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

/** A quoted path with a space in it, which a split at spaces takes apart (`'C:\Users\me\User Data\Login Dat?'`). */
const QUOTED_PATH_WITH_SPACE = /(['"])((?:[a-z]:|\\|\.{1,2}[\\/]|~|%\w+%|\$env:)[^'"\n;|{}\s]*\s[^'"\n;|{}]*)\1/gi;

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
    const spaced = Array.from(command.matchAll(QUOTED_PATH_WITH_SPACE), (match) => match[2]!);
    if (spaced.some((path) => isSensitiveRemotePath(path, operatingSystem))) return true;
    for (const chunk of [...seenRaw, ...spaced]) {
      if (!/[*?[]/.test(chunk)) continue;
      if (windowsGlobCandidates(chunk.replace(/^[({@]+|[)},;]+$/g, "")).some(globCouldMatchSensitivePath)) return true;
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
      // A quoted word on Windows can be a whole script (`-Command "$s=Get-Service *sql*; …"`), which is no pattern; the
      // words and paths in it were looked at above.
      if (windows && /[\s;|{}]/.test(cleaned)) continue;
      if (hasUnquotedGlobOrBrace || windows || programPattern) {
        const pattern = windows || programPattern ? cleaned : shellPattern.slice(offset).trim().replace(/[),;]+$/, "");
        if (seenGlobs.has(pattern)) continue;
        seenGlobs.add(pattern);
        // Braces hold script blocks in PowerShell and alternatives in a POSIX shell.
        const words = windows ? [pattern] : expandBraces(pattern);
        if (!words) return true;
        if (words.some((word) => (/[*?[]/.test(word) ? globCouldMatchSensitivePath(word) : words.length > 1 && isSensitiveRemotePath(word, operatingSystem)))) return true;
      }
    }
  }
  return false;
}
