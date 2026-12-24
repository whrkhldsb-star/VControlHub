/** Shared backup and restore runtime, including Windows hosts without bash or GNU utilities. */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { readBackupKeyCheck } from "./backup-key.mjs";
import path from "node:path";

const runtimeOs = () => process.getBuiltinModule("node:os");
export const IS_WINDOWS = process.platform === "win32";

/** Unit names rendered by the systemd installer, shared with the offline runbook. */
export function restoreServiceUnits(prefix = "vcontrolhub") {
  prefix ||= "vcontrolhub";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(prefix)) throw new Error("Invalid restore service prefix");
  return {
    services: ["next", "worker", "ssh-ws"].map(suffix => `${prefix}-${suffix}`),
    timer: `${prefix}-backup.timer`, backup: `${prefix}-backup.service`,
  };
}

/** An absent optional unit is harmless; masking a running unit does not stop it. */
export function optionalRestoreUnitStopped({ ok, load, active }) {
  return ok && (load === "not-found" || (Boolean(load) && (active === "inactive" || active === "failed")));
}

/** Resolve the OS identity from this installation before importing a database.
 * Branding and account names are independent, including for a slug of "root". */
export async function resolveRestoreAppUser({ explicit, runtime, env, prefix, systemd, uid }, run = runBinary) {
  let appUser = explicit?.trim();
  if (!appUser && systemd) {
    const [next] = restoreServiceUnits(prefix).services;
    const result = await run("systemctl", ["show", "-p", "User", "--value", `${next}.service`]).catch(() => null);
    appUser = result?.stdout.trim();
  }
  appUser ||= runtime?.APP_USER?.trim() || env?.APP_USER?.trim() || "vcontrolhub";
  if (uid === 0 && appUser !== "root") {
    const account = await run("id", ["-u", "--", appUser]).catch(() => null);
    if (!/^[1-9]\d*$/.test(account?.stdout.trim() ?? "")) {
      throw new Error(`Cannot confirm a non-root service account for APP_USER=${appUser}; check APP_USER before importing the database`);
    }
  }
  return appUser;
}

/** Only an explicitly configured root login may run promoted code as root. */
export function restoreNodeInvocation(args, appUser, uid) {
  return uid === 0 && appUser !== "root"
    ? ["/usr/sbin/runuser", ["-u", appUser, "--", process.execPath, ...args]]
    : [process.execPath, args];
}

/** Prefix logger factory: `makeLogger("restore")` → `[restore] ...`. */
export function makeLogger(label) {
  return {
    log: (message) => console.log(`[${label}] ${message}`),
    fail: (message) => {
      console.error(`[${label}] ${message}`);
      process.exit(1);
    },
  };
}

/** Parse literal dotenv assignments, including recovery keys in older backups.
 * Node util.parseEnv truncates an escaped quote in a double-quoted key; dotenv
 * retains it. A changed key would make the restored data unreadable. */
export function parseEnvFile(content) {
  const values = Object.create(null);
  const records = /^[ \t]*(?:export[ \t]+)?([\w.-]+)(?:[ \t]*=[ \t]*|:[ \t]+)('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`|[^#\n]*)[ \t]*(?:#[^\n]*)?$/gm;
  for (const [, key, raw] of content.replace(/\r\n?/g, "\n").matchAll(records)) {
    let value = raw.trim();
    if (value.length >= 2 && ['"', "'", "`"].includes(value[0]) && value.at(-1) === value[0]) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replaceAll("\\n", "\n").replaceAll("\\r", "\r");
    }
    values[key] = value;
  }
  return values;
}

/**
 * Read the runner env file into a plain object. A missing file yields `{}` —
 * callers that treat it as fatal check afterwards, so both the tolerate and
 * fail-hard policies stay one-liners.
 */
export async function readEnvFile(envFile) {
  try {
    return parseEnvFile(await fs.readFile(envFile, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Find an executable: PATH search first, then platform install roots
 * (PG_INSTALL_DIR env extra). Windows probes `.exe`/`.com`/`.bat`/`.cmd`
 * variants and the Program Files PostgreSQL major-version layout; POSIX
 * probes the distro postgresql packaging roots.
 */
export async function findBinary(name) {
  const dirs = [
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    ...(process.env.PG_INSTALL_DIR ? [process.env.PG_INSTALL_DIR] : []),
  ];
  if (IS_WINDOWS) {
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    for (let major = 18; major >= 12; major -= 1) {
      dirs.push(path.join(programFiles, "PostgreSQL", String(major), "bin"));
    }
  } else {
    dirs.push("/usr/lib/postgresql/16/bin", "/usr/lib/postgresql/15/bin", "/usr/lib/postgresql/14/bin", "/usr/local/bin", "/usr/bin");
  }
  const candidates = IS_WINDOWS ? [name, `${name}.exe`, `${name}.com`, `${name}.bat`, `${name}.cmd`] : [name];
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      try {
        await fs.access(full);
        return full;
      } catch {
        // keep searching
      }
    }
  }
  return null;
}

let cachedTar;
/** Resolve the tar binary once per process (TAR_BIN override wins). */
export async function findTar() {
  if (process.env.TAR_BIN) return process.env.TAR_BIN;
  if (!cachedTar) cachedTar = (await windowsTar()) || (await findBinary("tar")) || "tar";
  return cachedTar;
}

/**
 * On Windows, the system's own tar (bsdtar) reads drive paths. Git for Windows puts GNU tar first on PATH, and it
 * reads "E:\backups\x.tar.gz" as host "E" and fails ("Cannot connect to E: resolve failed").
 */
async function windowsTar() {
  if (process.platform !== "win32") return null;
  const candidate = path.join(process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows", "System32", "tar.exe");
  return fs.access(candidate).then(() => candidate, () => null);
}

/**
 * Where file history bodies are kept: FILE_VERSION_DIR, else the data root's
 * "file-versions" (as src/lib/storage/file-versions.ts resolves it).
 */
export function fileVersionDir(env) {
  const configured = (env.FILE_VERSION_DIR ?? "").trim();
  if (configured) return path.resolve(env.APP_DIR || process.cwd(), configured);
  return process.platform === "win32"
    ? path.join(env.PROGRAMDATA ?? path.join(runtimeOs().homedir(), "AppData", "Local"), "VControlHub", "file-versions")
    : "/var/lib/vcontrolhub/file-versions";
}

/** Manifest naming the archive member that holds file history bodies kept outside the app directory. */
export const FILE_VERSIONS_MANIFEST = "file-versions.json";
export const ENV_MEMBERS = [".env", ".env.production", ".env.local", ".env.runtime"];
export const INTEGRITY_MANIFEST = "backup-integrity.json";

const LIBPQ_SECRETS = ["password", "sslpassword"];
// libpq conninfo values may quote whitespace and escape quotes or spaces.
const conninfoValue = /'(?:\\.|[^'\\])*'?|"(?:\\.|[^"\\])*"?|(?:\\.|[^\s\\])*/.source;
const secretAssignment = new RegExp("(\\b(?:" + LIBPQ_SECRETS.join("|") + ")\\s*=\\s*)(?:" + conninfoValue + ")", "gi");

export function redactConnectionString(text) {
  // An @ in a query value is data, so removing everything before the last
  // apparent userinfo delimiter can leave part of the passphrase visible.
  return text.replace(/\b(postgres(?:ql)?:\/\/)[^\s]+/gi, "$1[REDACTED]")
    .replace(secretAssignment, "$1[REDACTED]");
}

/**
 * Run a child process to completion with bounded stdout/stderr capture and
 * connection-string redaction. Rejects on nonzero exit or spawn error with a
 * `<basename> exited with code N: <stderr>` message.
 *
 * `okExitCodes`: nonzero exit codes that still count as success (resolved with
 * the `code`), for tools whose exit status distinguishes a warning from a failure.
 */
export function runBinary(binary, args, options = {}) {
  const { okExitCodes = [], onSpawn, ...spawnOptions } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], ...spawnOptions });
    onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on?.("data", (chunk) => {
      stdout = (stdout + String(chunk)).slice(-1024 * 1024);
    });
    child.stderr?.on?.("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-16 * 1024);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 || okExitCodes.includes(code)) resolve({ stdout, stderr: redactConnectionString(stderr), code });
      else reject(new Error(`${path.basename(binary)} exited with code ${code}: ${redactConnectionString(stderr).trim()}`));
    });
  });
}

/** Current timestamp `YYYYMMDD_HHMMSS` in local time (matches bash runners). */
export function timestamp() {
  const now = new Date();
  const pad = (value, length = 2) => String(value).padStart(length, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * Connection parameters libpq accepts in a URI. libpq refuses any other key outright ("invalid URI query
 * parameter"), including the ones the application itself reads from DATABASE_URL (pool_max, connection_limit,
 * pool_idle_timeout; Prisma's schema, pgbouncer ...), which made pg_dump and psql, so every backup and restore,
 * fail for such a URL.
 */
const LIBPQ_URI_PARAMETERS = new Set([
  "host", "hostaddr", "port", "dbname", "user", "password", "passfile", "channel_binding", "connect_timeout",
  "client_encoding", "options", "application_name", "fallback_application_name", "keepalives", "keepalives_idle",
  "keepalives_interval", "keepalives_count", "tcp_user_timeout", "replication", "gssencmode", "sslmode",
  "requiressl", "sslcompression", "sslcert", "sslkey", "sslpassword", "sslcertmode", "sslrootcert", "sslcrl",
  "sslcrldir", "sslsni", "requirepeer", "ssl_min_protocol_version", "ssl_max_protocol_version", "krbsrvname",
  "gsslib", "gssdelegation", "service", "target_session_attrs", "load_balance_hosts", "sslnegotiation",
  "min_protocol_version", "max_protocol_version", "require_auth",
]);

export const COMPOSE_DATABASE_URL_PLACEHOLDER = "postgresql://vcontrolhub@postgres:5432/vcontrolhub";

/**
 * Expand Compose's raw POSTGRES_* environment fields into a percent-encoded
 * DATABASE_URL only when VCH_COMPOSE_BUILD_DATABASE_URL=1, POSTGRES_PASSWORD is
 * set, and DATABASE_URL is unset or still the shipped placeholder. Custom
 * operator DATABASE_URL overrides (e.g. an external database) are preserved.
 */
export function resolveComposeDatabaseUrl(env) {
  const raw = typeof env?.DATABASE_URL === "string" ? env.DATABASE_URL.trim() : "";
  if (
    env?.VCH_COMPOSE_BUILD_DATABASE_URL === "1" &&
    typeof env?.POSTGRES_PASSWORD === "string" &&
    env.POSTGRES_PASSWORD.length > 0 &&
    (!raw || raw === COMPOSE_DATABASE_URL_PLACEHOLDER)
  ) {
    const user = encodeURIComponent(env.POSTGRES_USER || "vcontrolhub");
    const password = encodeURIComponent(env.POSTGRES_PASSWORD);
    const host = env.POSTGRES_HOST || "postgres";
    const port = env.POSTGRES_PORT || "5432";
    const db = encodeURIComponent(env.POSTGRES_DB || "vcontrolhub");
    return `postgresql://${user}:${password}@${host}:${port}/${db}`;
  }
  return raw;
}

/** For Windows versioned installs (<root>/.vch-releases/current), resolve the stable installation root. */
export function stableInstallRoot(appDir) {
  const resolved = path.resolve(appDir);
  if (
    path.basename(resolved).toLowerCase() === "current" &&
    path.basename(path.dirname(resolved)).toLowerCase() === ".vch-releases"
  ) {
    return path.dirname(path.dirname(resolved));
  }
  return resolved;
}

/**
 * Resolve PostgreSQL connection argv from the merged environment:
 * DATABASE_URL wins; otherwise discrete host/port/user/name (+PGPASSWORD).
 */
export function pgConnection(env) {
  const effectiveUrl = resolveComposeDatabaseUrl(env);
  if (effectiveUrl) {
    const childEnv = { ...env };
    if (effectiveUrl !== env.DATABASE_URL) {
      childEnv.DATABASE_URL = effectiveUrl;
    }
    let url;
    try {
      url = new URL(effectiveUrl);
      if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error();
      if (url.password) childEnv.PGPASSWORD = decodeURIComponent(url.password);
      if (url.searchParams.has("password")) {
        childEnv.PGPASSWORD = url.searchParams.get("password");
        url.searchParams.delete("password");
      }
      url.password = "";
      for (const key of [...url.searchParams.keys()]) {
        if (!LIBPQ_URI_PARAMETERS.has(key)) url.searchParams.delete(key);
      }
    } catch {
      throw new Error("Invalid PostgreSQL connection URL");
    }
    if (url.searchParams.has("sslpassword")) {
      throw new Error("Use a private libpq service file for sslpassword instead of DATABASE_URL");
    }
    // Credentials stay in the child environment, out of process argv and logs.
    return { connArgs: [url.toString()], childEnv };
  }
  const childEnv = { ...env };
  if (env.DATABASE_PASSWORD) childEnv.PGPASSWORD = env.DATABASE_PASSWORD;
  return {
    connArgs: [
      "-h", env.DATABASE_HOST || "127.0.0.1",
      "-p", env.DATABASE_PORT || "5432",
      "-U", env.DATABASE_USER || "postgres",
      "-d", env.DATABASE_NAME || env.APP_SLUG || "vcontrolhub",
    ],
    childEnv,
  };
}

/**
 * Host-level restore lock shared by every restore entrypoint (the app's
 * restore job, `npm run restore`, the restore-*.sh wrappers). Two restores of
 * different backups would otherwise overwrite the same database and file tree
 * concurrently. The in-app path additionally holds a PostgreSQL advisory lock
 * so app instances on other hosts are excluded too.
 *
 * The lock lives in the target installation's real directory and is removed
 * on exit. mkdir is atomic on every platform. The owner file lets a
 * lock left behind by a killed process on this host be reclaimed; a live owner
 * is never displaced. scripts/restore-files.sh implements the same protocol.
 */
export function restoreLockPath(appDir) {
  return path.join(appDir, ".restore.lock");
}

/**
 * Return true if an active (non-stale) offline restore lock exists for `appDir`.
 * A lock left behind by a crashed local PID does not block backups permanently.
 */
export async function hasLiveRestoreLock(appDir) {
  const lockDir = restoreLockPath(appDir);
  const stat = await fs.lstat(lockDir).catch(() => null);
  if (!stat) return false;
  const owner = await lockOwner(lockDir);
  if (staleOwner(owner)) return false;
  return true;
}

function readLockOwner(content) {
  const owner = {};
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^(pid|host|startedAt|token)=(.*)$/);
    if (match) owner[match[1]] = match[2];
  }
  return owner;
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function staleOwner(owner) {
  const pid = Number(owner.pid);
  return owner.host === runtimeOs().hostname() && Number.isInteger(pid) && pid > 0 && !processIsAlive(pid);
}

async function lockOwner(lockDir) {
  return readLockOwner(await fs.readFile(path.join(lockDir, "owner"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  }));
}

async function retireLock(lockDir) {
  // Once renamed, a new owner can acquire lockDir without our cleanup ever
  // touching its directory.
  const retired = `${lockDir}.retired-${randomUUID()}`;
  await fs.rename(lockDir, retired);
  await fs.rm(retired, { recursive: true });
}

async function reclaimStaleLock(lockDir) {
  const claim = `${lockDir}.reclaim`;
  try {
    await fs.mkdir(claim, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(`Restore lock recovery is already in progress (${claim}). Retry after the other restore runner exits. If it was killed during recovery, confirm all restore runners have stopped before removing the abandoned ${claim} directory.`);
    }
    throw error;
  }
  try {
    // Recheck under the exclusion shared by all reclaimers, including when
    // reading a legacy owner file with no token.
    if (!staleOwner(await lockOwner(lockDir))) return false;
    await retireLock(lockDir);
    return true;
  } finally {
    await fs.rmdir(claim);
  }
}

export async function acquireRestoreLock(appDir) {
  const lockDir = restoreLockPath(appDir);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.mkdir(lockDir, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const owner = await lockOwner(lockDir);
      if (attempt === 0 && staleOwner(owner) && await reclaimStaleLock(lockDir)) continue;
      throw new Error(
        `another restore is already running for ${appDir} (lock ${lockDir}, pid ${owner.pid ?? "unknown"} on ${owner.host ?? "unknown host"} since ${owner.startedAt ?? "unknown"}). Wait for it to finish; remove the lock only if that process is gone.`,
      );
    }
    const token = randomUUID();
    try {
      await fs.writeFile(path.join(lockDir, "owner"),
        `pid=${process.pid}\nhost=${runtimeOs().hostname()}\nstartedAt=${new Date().toISOString()}\ntoken=${token}\n`,
        { flag: "wx", mode: 0o600 });
    } catch (error) {
      await retireLock(lockDir);
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      const owner = await lockOwner(lockDir);
      if (owner.token === token && owner.host === runtimeOs().hostname() && owner.pid === String(process.pid)) {
        await retireLock(lockDir);
      }
    };
  }
  throw new Error(`could not acquire restore lock ${lockDir}`);
}

export const RESTORE_DATA_ROOTS = ["storage", "uploads", "downloads", "logs"];
export const RECOVERY_KEY_MEMBER = "recovery-encryption-key.json";
const codeRoots = ["public", "prisma", "package.json", "package-lock.json"];
const manifests = [FILE_VERSIONS_MANIFEST, "external-data.json", INTEGRITY_MANIFEST, RECOVERY_KEY_MEMBER];

function memberName(raw) {
  const name = raw.replace(/^(?:\.\/)+/, "").replace(/\/$/, "");
  if (name === "." || name === "") return "";
  if (name.includes("\\") || name.split("/").some((part) => !part || part === ".." || part === "." ||
      (IS_WINDOWS && (/[<>:"|?*]|[. ]$/.test(part) || /^(?:CON|AUX|NUL|PRN|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)))) || /^[A-Za-z]:/.test(name)) {
    throw new Error("unsafe archive member");
  }
  return name;
}

// Offline restore can be running as root with builder-provided node_modules.
// Read regular ustar/GNU/PAX members with Node built-ins only. Inspection and
// extraction use this same decoder; no second tar implementation resolves names.
const tarBlock = 512;
function tarNumber(field) {
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  let value;
  if (field[0] === 0x80) {
    value = 0;
    for (const byte of field.subarray(1)) value = value * 256 + byte;
  } else if (/^[0-7]*$/.test(text)) value = parseInt(text || "0", 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid tar number");
  return value;
}
const tarText = bytes => bytes.toString("utf8").replace(/\0.*$/s, "");

function paxFields(body) {
  const fields = Object.create(null);
  for (let pos = 0; pos < body.length;) {
    const sep = body.indexOf(32, pos);
    const lengthText = body.toString("ascii", pos, sep);
    const end = pos + Number(lengthText);
    if (sep < 0 || !/^\d+$/.test(lengthText) || end <= sep + 1 || end > body.length || body[end - 1] !== 10) throw new Error("invalid PAX record");
    const record = body.toString("utf8", sep + 1, end - 1);
    const eq = record.indexOf("=");
    if (eq <= 0 || record.startsWith("GNU.sparse.") || record.startsWith("SCHILY.filetype=")) throw new Error("unsupported PAX record");
    fields[record.slice(0, eq)] = record.slice(eq + 1);
    pos = end;
  }
  return fields;
}

async function walkArchive(archive, visit, signal) {
  signal?.throwIfAborted();
  const file = createReadStream(archive, { signal });
  const chunks = file.pipe(createGunzip());
  file.on("error", error => chunks.destroy(error));
  try {
    const iter = chunks[Symbol.asyncIterator]();
    let pending = Buffer.alloc(0);
    async function* take(length) {
      while (length) {
        if (!pending.length) {
          const next = await iter.next();
          if (next.done) throw new Error("truncated tar archive");
          pending = next.value;
        }
        const part = pending.subarray(0, length);
        pending = pending.subarray(part.length);
        length -= part.length;
        yield part;
      }
    }
    async function read(length) {
      const parts = [];
      for await (const part of take(length)) parts.push(part);
      return Buffer.concat(parts, length);
    }
    let local = {}, global = {};
    for (;;) {
      const header = await read(tarBlock);
      if (header.every(byte => byte === 0)) {
        // Drain through the gzip trailer, rejecting a second hidden archive.
        if (pending.some(Boolean)) throw new Error("unexpected trailing tar data");
        for (;;) {
          const next = await iter.next();
          if (next.done) return;
          if (next.value.some(Boolean)) throw new Error("unexpected trailing tar data");
        }
      }
      const checksum = tarNumber(header.subarray(148, 156));
      header.fill(32, 148, 156);
      if (header.reduce((sum, byte) => sum + byte, 0) !== checksum) throw new Error("invalid tar checksum");
      const flag = String.fromCharCode(header[156]);
      const magic = header.toString("latin1", 257, 263);
      if (magic !== "ustar\0" && magic !== "ustar ") throw new Error("unrecognized tar format");
      let size = tarNumber(header.subarray(124, 136));
      if (["L", "x", "g"].includes(flag)) {
        if (size > 1024 * 1024) throw new Error("oversized tar extension header");
        const body = await read(size);
        if (flag === "L") local.path = tarText(body);
        else if (flag === "g") global = { ...global, ...paxFields(body) };
        else local = { ...local, ...paxFields(body) };
      } else {
        if (!["0", "\0", "5"].includes(flag)) throw new Error("archive links and special files are not supported");
        const pax = { ...global, ...local };
        local = {};
        if (pax.size !== undefined) {
          size = Number(pax.size);
          if (!/^\d+$/.test(pax.size) || !Number.isSafeInteger(size)) throw new Error("invalid PAX size");
        }
        const prefix = magic === "ustar\0" ? tarText(header.subarray(345, 500)) : "";
        const name = pax.path ?? (prefix ? prefix + "/" : "") + tarText(header.subarray(0, 100));
        const type = flag === "5" ? "directory" : "file";
        const member = memberName(name);
        if (name.includes("\0") || (!member && type !== "directory")) throw new Error("unsafe archive member");
        const entry = take(size);
        entry.header = { type, name, size, mode: tarNumber(header.subarray(100, 108)) };
        await visit(entry, member);
        for await (const chunk of entry) void chunk; // drain unselected members
      }
      await read((tarBlock - size % tarBlock) % tarBlock);
    }
  } finally {
    chunks.destroy();
    file.destroy();
  }
}

export async function extractDatabaseMember(archive, targetDir, databaseMember, signal) {
  const target = path.join(targetDir, "database.sql.gz");
  let found = false;
  await walkArchive(archive, async (entry, name) => {
    if (name !== "database.sql.gz") return;
    if (entry.header.type !== "file" || entry.header.name !== databaseMember) throw new Error("invalid database member");
    await pipeline(entry, createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
    found = true;
  }, signal);
  if (!found) throw new Error("archive does not contain database.sql.gz");
  return target;
}

const withinMember = (name, root) => name === root || name.startsWith(root + "/");

export async function inspectArchive(archive, signal) {
  const members = new Map();
  const metadata = new Map();
  let databaseMember = null;
  await walkArchive(archive, async (entry, name) => {
    if (!name) return;
    if (members.has(name)) throw new Error("duplicate archive member");
    const { type, size } = entry.header;
    members.set(name, type);
    if (name === "database.sql.gz") {
      if (type !== "file") throw new Error("invalid database member");
      databaseMember = entry.header.name;
    }
    if (manifests.includes(name)) {
      if (type !== "file" || size > 1024 * 1024) throw new Error("invalid archive manifest");
      const parts = [];
      for await (const chunk of entry) parts.push(chunk);
      const manifest = JSON.parse(Buffer.concat(parts).toString("utf8"));
      if (manifest?.version !== 1) throw new Error("invalid archive manifest version");
      metadata.set(name, manifest);
    }
  }, signal);
  function declaredRoot(entry, history) {
    if (typeof entry?.member !== "string" || !entry.member || memberName(entry.member) !== entry.member ||
        !members.has(entry.member) || (history && members.get(entry.member) !== "directory") ||
        [...codeRoots, ...manifests, ...ENV_MEMBERS, "database.sql.gz"].some((r) => withinMember(entry.member, r)) ||
        (!history && RESTORE_DATA_ROOTS.some((r) => withinMember(entry.member, r)))) throw new Error("invalid archive data root");
    return entry.member;
  }
  const versions = metadata.get(FILE_VERSIONS_MANIFEST);
  const history = versions ? declaredRoot(versions, true) : null;
  const external = metadata.get("external-data.json");
  if (external && !Array.isArray(external.paths)) throw new Error("invalid external data manifest");
  const roots = (external?.paths ?? []).map((r) => declaredRoot(r, false));
  const files = new Set();
  for (const [name, type] of members) {
    if (RESTORE_DATA_ROOTS.includes(name) && type !== "directory") throw new Error("invalid data directory");
    if (ENV_MEMBERS.includes(name) && type !== "file") throw new Error("invalid environment member");
    if (RESTORE_DATA_ROOTS.some((r) => withinMember(name, r)) || ENV_MEMBERS.includes(name) || name === RECOVERY_KEY_MEMBER || (history && withinMember(name, history))) files.add(name);
    else if (name !== "database.sql.gz" && !manifests.includes(name) && !codeRoots.some((r) => withinMember(name, r)) &&
      !roots.some((r) => withinMember(name, r)) && !(type === "directory" && [...roots, history].some((r) => r?.startsWith(name + "/")))) {
      throw new Error("archive contains an unrecognized installation member");
    }
  }
  const integrity = metadata.get(INTEGRITY_MANIFEST);
  const encryptionKeyCheck = readBackupKeyCheck(integrity?.encryptionKeyCheck);
  return { databaseMember, files, history, externalRoots: roots, sourceSchema: integrity?.databaseSchema, encryptionKeyCheck };
}

/** Extract only exact planned members into private staging. */
export async function extractRestoreFiles(archive, staging, plan) {
  await walkArchive(archive, async (entry, name) => {
    if (!plan.files.has(name)) return;
    const history = plan.history && withinMember(name, plan.history);
    const dest = history ? path.join(staging + "-file-versions", name.slice(plan.history.length)) : path.join(staging, name);
    if (entry.header.type === "directory") await fs.mkdir(dest, { recursive: true, mode: 0o700 });
    else {
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await pipeline(entry, createWriteStream(dest, { flags: "wx", mode: entry.header.mode & 0o777 }));
    }
  });
}

export function pgDumpSchemaArgs(schema = "public") {
  const effective = typeof schema === "string" && schema.trim() ? schema.trim() : "public";
  return ["--schema", '"' + effective.replaceAll('"', '""') + '"'];
}

export async function* checkRestoreSchema(chunks, schema) {
  let head = Buffer.alloc(0);
  let checked = false;
  const verify = () => {
    const marker = /^-- VControlHub application schema ([0-9a-f]+)\r?$/m.exec(head.toString());
    if (marker && marker[1] !== Buffer.from(schema).toString("hex")) throw new Error("Backup and target application schemas differ");
  };
  for await (const chunk of chunks) {
    if (!checked) {
      const prefix = chunk.subarray(0, 256 - head.length);
      head = Buffer.concat([head, prefix]);
      if (head.length < 256) continue;
      verify();
      checked = true;
      yield head;
      if (prefix.length < chunk.length) yield chunk.subarray(prefix.length);
      continue;
    }
    yield chunk;
  }
  if (!checked && head.length) {
    verify();
    yield head;
  }
}

export function applicationSchema(env) {
  const effectiveUrl = resolveComposeDatabaseUrl(env);
  const schema = (effectiveUrl && new URL(effectiveUrl).searchParams.get("schema")) || "public";
  if (Buffer.byteLength(schema) > 63 || /[\0-\x1f\x7f]/.test(schema) || /^pg_|^information_schema$/i.test(schema)) throw new Error("Invalid application schema");
  return schema;
}

const ALLOWED_PSQL_META_LINE = /^[ \t]*\\(?:un)?restrict(?:\s+[A-Za-z0-9_-]+)?[ \t]*$/;
// Only match pg_dump's exact single-statement `COPY [schema.]table [(cols)] FROM stdin;`
// with no embedded semicolons, comments, or subqueries so a crafted line like
// `COPY (SELECT 1) TO STDOUT; -- FROM stdin;` cannot flip `inCopyData = true`.
const COPY_FROM_STDIN_LINE =
  /^[ \t]*COPY[ \t]+(?:[A-Za-z_][A-Za-z0-9_$]*|"[^"\r\n]+")(?:\.(?:[A-Za-z_][A-Za-z0-9_$]*|"[^"\r\n]+"))?[ \t]*(?:\([^;()\r\n]*\))?[ \t]+FROM[ \t]+stdin[ \t]*;[ \t]*$/i;
const SAFE_STANDARD_CONFORMING_STRINGS_LINE =
  /^[ \t]*(?:SET[ \t]+(?:(?:SESSION|LOCAL)[ \t]+)?standard_conforming_strings[ \t]*(?:=|TO)[ \t]*'?on'?|SELECT[ \t]+pg_catalog\.set_config\(\s*'standard_conforming_strings'\s*,\s*'on'\s*,\s*(?:true|false)\s*\))[ \t]*;[ \t]*$/i;
// Allow all valid PostgreSQL server/database encodings (e.g. UTF8, SQL_ASCII,
// LATIN1..10, EUC_*, WIN*, KOI8*) while refusing client-only encodings whose
// multibyte trailing 0x5C bytes can eat `\'` escapes (SJIS, SHIFT_JIS_2004,
// BIG5, GBK, GB18030, UHC, JOHAB).
const SAFE_CLIENT_ENCODING_LINE =
  /^[ \t]*SET[ \t]+(?:(?:SESSION|LOCAL)[ \t]+)?(?:client_encoding[ \t]*(?:=|TO)|NAMES)[ \t]*'?(?:UTF8|UNICODE|SQL_ASCII|LATIN(?:[1-9]|10)|ISO_8859_[5678]|WIN(?:866|874|125[0-8])|KOI8[RU]|EUC_(?:JP|CN|KR|TW|JIS_2004)|MULE_INTERNAL)'?[ \t]*;[ \t]*$/i;
// Explicit allowlist of pg_dump's literal set_config() calls; any other set_config()
// (including quoted `"set_config"`, split across lines, or inside DO $$...$$) is refused.
const SAFE_PG_DUMP_SET_CONFIG_LINE =
  /^[ \t]*SELECT[ \t]+pg_catalog\.set_config\(\s*'(?:search_path|check_function_bodies|xmloption|client_min_messages|row_security|lock_timeout|idle_in_transaction_session_timeout|statement_timeout|transaction_timeout|default_tablespace|default_table_access_method)'\s*,\s*'[^'\\]*'\s*,\s*(?:true|false)\s*\)[ \t]*;[ \t]*$/i;
const SQL_IDENT_CHAR = /[A-Za-z0-9_$\x80-\xff]/;

/**
 * Across PostgreSQL 13–17, `psqlscan.l` disagrees on numeric/parameter-prefixed
 * quote and dollar-quote tokens (`1a$q$`, `$1a$q$`, `1$a$`, `1.5$q$`, `1E'...'`,
 * `1U&'...'`). `pg_dump` never emits any of these outside strings or COPY data,
 * so fail closed whenever a `$`, `E'`, or `U&'` immediately follows a digit or
 * `$<digit>` token run.
 */
function hasAmbiguousNumericPrefix(line, pos) {
  if (pos === 0) return false;
  let k = pos - 1;
  while (k >= 0 && SQL_IDENT_CHAR.test(line[k])) k -= 1;
  const runStart = k + 1;
  if (runStart === pos) return false;
  const first = line[runStart];
  if (first >= "0" && first <= "9") return true;
  if (first === "$" && runStart + 1 < pos) {
    const second = line[runStart + 1];
    if (second >= "0" && second <= "9") return true;
  }
  return false;
}

/**
 * Returns true if `psql --version` output indicates a PostgreSQL release that
 * supports the CVE-2025-8714 `\restrict <key>` meta-command (13.22+, 14.19+,
 * 15.14+, 16.10+, 17.6+, 18+).
 */
export function psqlSupportsRestrict(versionOutput) {
  const match = /\b(\d+)\.(\d+)\b/.exec(String(versionOutput ?? ""));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major >= 18) return true;
  if (major === 17) return minor >= 6;
  if (major === 16) return minor >= 10;
  if (major === 15) return minor >= 14;
  if (major === 14) return minor >= 19;
  if (major === 13) return minor >= 22;
  return false;
}

/**
 * Scan a SQL line outside COPY data blocks for unquoted psql backslash
 * meta-commands (e.g. `\!`, `\copy`, `\o`, `\i`, `\gexec`, `\setenv`), tracking
 * single-quoted strings, double-quoted identifiers, dollar-quoted strings, and
 * SQL comments across lines so legitimate string contents pass while CVE-2025-8714
 * style command injections fail fast before psql reads them.
 */
function scanSqlLineForMetaCommands(line, state, terminators) {
  const startedClean = !state.inSingleQuote && !state.inDoubleQuote && !state.dollarTag && state.blockCommentDepth === 0;
  if (startedClean) {
    if (ALLOWED_PSQL_META_LINE.test(line)) return;
    if (/^[ \t]*\\/.test(line)) {
      throw new Error("Disallowed psql meta-command in database dump");
    }
  }
  let activeCode = "";
  let unquotedCode = "";
  let dollarCode = "";
  let justClosedDollar = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.blockCommentDepth > 0) {
      if (ch === "/" && next === "*") { state.blockCommentDepth += 1; i += 2; continue; }
      if (ch === "*" && next === "/") {
        state.blockCommentDepth -= 1;
        if (state.blockCommentDepth === 0) {
          activeCode += " ";
          unquotedCode += " ";
        }
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (state.dollarTag) {
      if (line.startsWith(state.dollarTag, i)) {
        i += state.dollarTag.length;
        state.dollarTag = null;
        activeCode += " ";
        unquotedCode += " ";
        justClosedDollar = true;
        continue;
      }
      dollarCode += ch;
      i += 1;
      continue;
    }
    if (state.inSingleQuote) {
      activeCode += ch;
      if (ch === "'" && next === "'") { activeCode += next; i += 2; continue; }
      if (ch === "\\" && state.escapeString && i + 1 < line.length) { activeCode += next; i += 2; continue; }
      if (ch === "'") { state.inSingleQuote = false; state.escapeString = false; unquotedCode += " "; }
      i += 1;
      continue;
    }
    if (state.inDoubleQuote) {
      activeCode += ch;
      if (ch === '"' && next === '"') { activeCode += next; i += 2; continue; }
      if (ch === '"') { state.inDoubleQuote = false; unquotedCode += " "; }
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") break; // rest of line is a SQL line comment
    if (ch === "/" && next === "*") { state.blockCommentDepth = 1; i += 2; continue; }
    // E'...' / e'...', U&'...', and $tag$...$tag$ are ONLY recognized at identifier
    // boundaries; numeric/parameter-prefixed variants (e.g. `1a$q$`, `$1$a$`, `1E'...'`)
    // lex inconsistently across PG 13–17 and are never emitted by pg_dump, so refuse them.
    const atBoundary = i === 0 || justClosedDollar || !SQL_IDENT_CHAR.test(line[i - 1]);
    justClosedDollar = false;
    if ((ch === "E" || ch === "e") && next === "'") {
      if (hasAmbiguousNumericPrefix(line, i)) {
        throw new Error("Disallowed ambiguous SQL token before escape string in database dump");
      }
      if (atBoundary) {
        activeCode += ch + next;
        unquotedCode += " ";
        state.inSingleQuote = true;
        state.escapeString = true;
        i += 2;
        continue;
      }
    }
    if ((ch === "U" || ch === "u") && next === "&" && line[i + 2] === "'") {
      if (hasAmbiguousNumericPrefix(line, i)) {
        throw new Error("Disallowed ambiguous SQL token before unicode escape string in database dump");
      }
      if (atBoundary) {
        activeCode += ch + next + "'";
        unquotedCode += " ";
        state.inSingleQuote = true;
        state.escapeString = false;
        i += 3;
        continue;
      }
    }
    if ((ch === "U" || ch === "u") && next === "&" && line[i + 2] === '"') {
      if (hasAmbiguousNumericPrefix(line, i) || atBoundary) {
        throw new Error("Disallowed unicode-escaped identifier in database dump");
      }
    }
    if (ch === "'") { activeCode += ch; unquotedCode += " "; state.inSingleQuote = true; state.escapeString = false; i += 1; continue; }
    if (ch === '"') { activeCode += ch; unquotedCode += " "; state.inDoubleQuote = true; i += 1; continue; }
    if (ch === "$") {
      if (hasAmbiguousNumericPrefix(line, i)) {
        throw new Error("Disallowed ambiguous SQL token before dollar delimiter in database dump");
      }
      if (atBoundary) {
        const m = /^\$(?:[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*)?\$/.exec(line.slice(i));
        if (m) {
          state.dollarTag = m[0];
          unquotedCode += " ";
          i += m[0].length;
          continue;
        }
      }
    }
    if (ch === "\\") {
      throw new Error("Disallowed psql meta-command in database dump");
    }
    if (ch === ";") terminators?.push(i);
    activeCode += ch;
    unquotedCode += ch;
    i += 1;
  }
  // The schema-aware path validates settings, function bodies and statement
  // types against a complete grammar. Its lexer need not guess them from
  // individual physical lines. Keep the drill-only filter's legacy checks.
  if (terminators) return;
  const combinedCode = activeCode + "\n" + dollarCode;
  // Turning standard_conforming_strings off or switching client_encoding to a
  // backslash-bearing multibyte encoding (SJIS/BIG5/GBK/GB18030/UHC) desyncs
  // psql's lexer from the scanner. Also refuse anonymous DO blocks, dynamic
  // EXECUTE inside dollar-quoted code, pg_settings updates (which call set_config
  // via the pg_settings_u rule), and any non-allowlisted set_config token.
  if (/\bstandard_conforming_strings\b/i.test(combinedCode)) {
    if (!startedClean || !SAFE_STANDARD_CONFORMING_STRINGS_LINE.test(line)) {
      throw new Error("Disallowed standard_conforming_strings setting in database dump");
    }
  }
  for (const match of unquotedCode.matchAll(/;|[A-Za-z_][A-Za-z0-9_]*/g)) {
    const tok = match[0].toUpperCase();
    if (tok === ";") {
      state.atStatementStart = true;
      state.pendingSet = false;
    } else if (state.atStatementStart) {
      state.atStatementStart = false;
      state.pendingSet = tok === "SET";
    } else if (state.pendingSet && tok === "NAMES") {
      if (!startedClean || !SAFE_CLIENT_ENCODING_LINE.test(line)) {
        throw new Error("Disallowed client_encoding setting in database dump");
      }
    }
  }
  if (/\bclient_encoding\b/i.test(combinedCode) || /\bSET\s+(?:(?:SESSION|LOCAL)\s+)?NAMES\b/i.test(dollarCode)) {
    if (!startedClean || !SAFE_CLIENT_ENCODING_LINE.test(line)) {
      throw new Error("Disallowed client_encoding setting in database dump");
    }
  }
  if (/\bpg_settings\b/i.test(combinedCode)) {
    throw new Error("Disallowed pg_settings access in database dump");
  }
  if (/\bset_config\b/i.test(combinedCode)) {
    if (
      !startedClean ||
      (!SAFE_STANDARD_CONFORMING_STRINGS_LINE.test(line) && !SAFE_PG_DUMP_SET_CONFIG_LINE.test(line))
    ) {
      throw new Error("Disallowed set_config call in database dump");
    }
  }
  if (
    /(?:^|;)\s*DO\b/i.test(activeCode) ||
    /\bEXECUTE\b/i.test(dollarCode) ||
    /\bUESCAPE\b/i.test(unquotedCode) ||
    /\b(?:query_to_xml(?:_and_xmlschema|schema)?|cursor_to_xml(?:schema)?|ts_stat|ts_rewrite)\b/i.test(unquotedCode)
  ) {
    throw new Error("Disallowed dynamic SQL block in database dump");
  }
}

const PG_IDENT_SRC = `(?:"(?:[^"\\r\\n]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;

function decodePgIdent(token) {
  if (token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1).replaceAll('""', '"');
  }
  return token.toLowerCase();
}

// Dump input is data, not a migration language. Recognize only complete
// pg_dump productions used by this application. Do not pass arbitrary DDL
// expressions or stored code through just because the first target is local.
const TRIGGER_FUNCTION = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-z_]\w*)\s*\(\s*\)\s+RETURNS\s+trigger\b[^;]*?\bAS\s+(\$\w*\$)([\s\S]*?)\2/gi;
const bodyHash = body => createHash("sha256").update(body.replaceAll("\r\n", "\n")).digest("hex");
/** Each trigger function the migrations define, with the SHA-256 of every body it has had (an older dump carries an older body): the only stored code a dump may create, and what the reset before an import drops. @returns {Promise<Map<string, Set<string>>>} */
export async function triggerFunctions(migrationsDir) {
  const functions = new Map(), missing = error => { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null; throw error; };
  for (const entry of (await fs.readdir(migrationsDir).catch(missing)) ?? []) {
    const sql = (await fs.readFile(path.join(migrationsDir, entry, "migration.sql"), "utf8").catch(missing)) ?? "";
    for (const [, name, , body] of sql.matchAll(TRIGGER_FUNCTION)) functions.set(name.toLowerCase(), (functions.get(name.toLowerCase()) ?? new Set()).add(bodyHash(body)));
  }
  return functions;
}
const dumpToken = /[ \t\r\n]+|--[^\r\n]*|\/\*|"(?:[^"]|"")*"|'(?:[^']|'')*'|\$(?:[A-Za-z_]\w*)?\$|[a-zA-Z_][\w$]*|\d+(?:\.\d+)?|::|<>|[(),.\[\];=~-]/gy;

function inspectDumpStatement(sql, schema, enums, functions) {
  const t = [];
  const reject = () => { throw new Error("Unrecognized or unsafe SQL statement in database dump"); };
  for (let at = 0; at < sql.length;) {
    dumpToken.lastIndex = at;
    const m = dumpToken.exec(sql);
    if (!m) reject();
    at = dumpToken.lastIndex;
    const v = m[0];
    if (v.startsWith("/*")) {
      let depth = 1;
      while (depth && at < sql.length) {
        if (sql.startsWith("/*", at)) { depth++; at += 2; }
        else if (sql.startsWith("*/", at)) { depth--; at += 2; }
        else at++;
      }
      if (depth) reject();
    } else if (v.startsWith("$")) {
      const end = sql.indexOf(v, at);
      if (end < 0) reject();
      t.push({ body: sql.slice(at, end) }); at = end + v.length;
    } else if (!/^[ \t\r\n]|^--/.test(v)) t.push(v);
  }
  if (!t.length) return "trivia";
  let pos = 0;
  const peek = () => t[pos];
  const take = word => {
    if (typeof peek() !== "string" || peek().toUpperCase() !== word) return false;
    pos++;
    return true;
  };
  const need = word => { if (!take(word)) reject(); };
  const any = (...words) => words.some(take);
  const ident = () => {
    const v = t[pos++];
    if (typeof v !== "string" || !/^(?:[a-zA-Z_][\w$]*|"(?:[^"]|"")+")$/.test(v)) reject();
    return decodePgIdent(v);
  };
  const scope = name => { if (name !== schema) throw new Error(`Refusing out-of-scope schema (target schema is "${schema}")`); };
  const object = () => { scope(ident()); need("."); return ident(); };
  const string = () => { const v = t[pos++]; if (typeof v !== "string" || !v.startsWith("'")) reject(); return v.slice(1, -1).replaceAll("''", "'"); };
  const number = () => { if (typeof peek() !== "string" || !/^\d+(?:\.\d+)?$/.test(t[pos++])) reject(); };
  const list = (item, open = "(", close = ")") => { need(open); if (!take(close)) { do { item(); } while (take(",")); need(close); } };
  const args = () => { need("("); need(")"); };
  const ifExists = () => { if (take("IF")) need("EXISTS"); };
  const type = () => {
    if (t[pos + 1] === ".") { if (!enums.has(object())) reject(); }
    else if (take("DOUBLE")) need("PRECISION");
    else if (take("TIMESTAMP")) {
      if (take("(")) { number(); need(")"); }
      if (any("WITH", "WITHOUT")) { need("TIME"); need("ZONE"); }
    } else if (take("CHARACTER")) { need("VARYING"); if (take("(")) { number(); need(")"); } }
    else if (take("NUMERIC")) { if (take("(")) { number(); if (take(",")) number(); need(")"); } }
    else if (!any("INTEGER", "INT", "BIGINT", "BOOLEAN", "TEXT", "JSONB", "DATE", "BYTEA")) reject();
    if (take("[")) need("]");
  };
  const literal = () => {
    if (typeof peek() === "string" && peek().startsWith("'")) string();
    else if (take("NOW")) args();
    else if (!any("CURRENT_TIMESTAMP", "FALSE", "TRUE", "NULL")) { take("-"); number(); }
    if (take("::")) type();
  };
  // Boolean operators only, with no general SQL function/subquery escape.
  const atom = () => {
    if (take("(")) { expression(); need(")"); }
    else if (take("NOT")) atom();
    else if (take("ANY")) { need("("); need("ARRAY"); list(literal, "[", "]"); need(")"); }
    else if (any("OLD", "NEW")) { need("."); ident(); }
    else if (/^(?:'|\d|false$|true$)/i.test(peek())) literal();
    else ident();
  };
  const expression = () => {
    atom();
    while (true) {
      if (take("IS")) { take("NOT"); if (take("NULL")) continue; need("DISTINCT"); need("FROM"); }
      else if (!any("AND", "OR", "=", "<>", "~")) return;
      atom();
    }
  };
  const predicate = () => { need("("); expression(); need(")"); };
  const column = () => {
    if (take("CONSTRAINT")) { ident(); need("CHECK"); predicate(); return; }
    ident(); type();
    if (take("DEFAULT")) {
      const array = () => { need("ARRAY"); list(literal, "[", "]"); if (take("::")) type(); };
      // Elements with a precision are cast twice: (ARRAY[]::timestamp without time zone[])::timestamp(3) without time zone[].
      if (take("(")) { array(); need(")"); need("::"); type(); }
      else if (typeof peek() === "string" && peek().toUpperCase() === "ARRAY") array();
      else literal();
    }
    if (take("NOT")) need("NULL");
  };
  let action = "keep";
  if (take("COPY")) {
    object(); if (peek() === "(") list(ident); need("FROM"); need("STDIN"); action = "copy";
  } else if (take("CREATE")) {
    if (take("SCHEMA")) { scope(ident()); action = "drop"; }
    else if (take("TYPE")) { const name = object(); need("AS"); need("ENUM"); list(string); enums.add(name); }
    else if (take("FUNCTION")) {
      const fn = object(); args(); need("RETURNS"); need("TRIGGER"); need("LANGUAGE"); need("PLPGSQL"); need("AS");
      const body = t[pos++]?.body;
      if (typeof body !== "string" || !functions.get(fn)?.has(bodyHash(body))) reject();
    } else if (take("TRIGGER")) {
      ident(); if (!any("AFTER", "BEFORE")) reject();
      do { if (!any("INSERT", "UPDATE", "DELETE")) reject(); if (take("OF")) { do { ident(); } while (take(",")); } } while (take("OR"));
      need("ON"); object(); need("FOR"); need("EACH"); need("ROW"); if (take("WHEN")) predicate();
      need("EXECUTE"); if (!any("FUNCTION", "PROCEDURE") || !functions.has(object())) reject(); args();
    } else if (any("UNIQUE", "INDEX")) {
      if (t[pos-1].toUpperCase() === "UNIQUE") need("INDEX");
      ident(); need("ON");
      object(); if (take("USING")) need("BTREE");
      need("(");
      do {
        ident();
        any("ASC", "DESC");
        if (take("NULLS") && !any("FIRST", "LAST")) reject();
      } while (take(","));
      need(")");
      // A partial index's predicate, as pg_dump prints it: the same function-free boolean grammar as a trigger's WHEN.
      if (take("WHERE")) expression();
    } else { take("UNLOGGED"); need("TABLE"); object(); list(column); }
  } else if (take("DROP")) {
    if (take("SCHEMA")) { ifExists(); scope(ident()); action = "drop"; }
    else if (take("TRIGGER")) { ifExists(); ident(); need("ON"); object(); }
    else { const fn = take("FUNCTION"); if (!fn && !any("TABLE", "INDEX", "TYPE", "SEQUENCE", "VIEW")) reject(); ifExists(); object(); if (fn) args(); }
  } else if (take("ALTER")) {
    if (take("SCHEMA")) { scope(ident()); need("OWNER"); need("TO"); ident(); action = "drop"; }
    else {
      need("TABLE"); ifExists(); take("ONLY"); object();
      if (take("DROP")) { need("CONSTRAINT"); ifExists(); ident(); }
      else {
        need("ADD"); if (take("CONSTRAINT")) ident();
        if (take("FOREIGN")) { need("KEY"); list(ident); need("REFERENCES"); object(); list(ident);
          while (take("ON")) { if (!any("DELETE", "UPDATE")) reject(); if (take("SET")) need("NULL"); else if (take("NO")) need("ACTION"); else if (!any("CASCADE", "RESTRICT")) reject(); }
        } else { if (take("PRIMARY")) need("KEY"); else need("UNIQUE"); list(ident); }
      }
    }
  } else if (take("COMMENT")) { need("ON"); need("SCHEMA"); scope(ident()); need("IS"); string(); action = "drop"; }
  else if (any("GRANT", "REVOKE")) {
    const grant = t[pos - 1].toUpperCase() === "GRANT";
    do { if (take("ALL")) take("PRIVILEGES"); else if (!any("USAGE", "CREATE")) reject(); } while (take(","));
    need("ON"); need("SCHEMA"); scope(ident()); need(grant ? "TO" : "FROM");
    do { ident(); } while (take(","));
    if (grant && take("WITH")) { need("GRANT"); need("OPTION"); }
    action = "drop";
  }
  else if (take("SELECT")) {
    if (!take("1")) {
      need("PG_CATALOG"); need(".");
      if (take("SET_CONFIG")) { need("("); if (string() !== "search_path") reject(); need(","); if (string() !== "") reject(); need(","); need("FALSE"); need(")"); action = "drop"; }
      else { need("SETVAL"); need("("); const ref = new RegExp(`^(${PG_IDENT_SRC})\\.${PG_IDENT_SRC}$`).exec(string()); if (!ref) reject(); scope(decodePgIdent(ref[1])); need(","); number(); need(","); if (!any("TRUE", "FALSE")) reject(); need(")"); }
    }
  } else if (take("SET")) {
    if (take("SEARCH_PATH")) { if (!any("=", "TO")) reject(); do { const name = ident(); if (name !== "pg_catalog") scope(name); } while (take(",")); action = "drop"; }
    else if (take("CLIENT_ENCODING")) {
      need("=");
      const encoding = string();
      if (!/^\w+$/.test(encoding) || !SAFE_CLIENT_ENCODING_LINE.test(`SET client_encoding = '${encoding}';`)) reject();
    } else {
      const setting = ident(); need("=");
      const allowed = new Map(Object.entries({ statement_timeout: "0", lock_timeout: "0", idle_in_transaction_session_timeout: "0", transaction_timeout: "0", standard_conforming_strings: "ON", check_function_bodies: "FALSE", xmloption: "CONTENT", client_min_messages: "WARNING", row_security: "OFF", default_tablespace: "''", default_table_access_method: "HEAP" }));
      if (!allowed.has(setting)) reject(); need(allowed.get(setting));
    }
  } else reject();
  need(";"); if (pos !== t.length) reject();
  return action;
}

/**
 * Refuse psql meta-commands except COPY terminators and pg_dump's restrict
 * guards. Blank the guards when restore supplies an outer \restrict.
 * With targetSchema, validate entire statements, drop schema management
 * commands and reject access to sibling schemas.
 *
 * @param {{ dropRestrictLines?: boolean, targetSchema?: string | null, functions?: Map<string, Set<string>> }} [options]
 */
export function createPsqlMetaCommandFilter({ dropRestrictLines = false, targetSchema = null, functions = new Map() } = {}) {
  return async function* filterPsqlMetaCommands(chunks) {
    let carry = "";
    let inCopyData = false;
    let statement = "";
    const enums = new Set();
    const sqlState = { inSingleQuote: false, escapeString: false, inDoubleQuote: false, dollarTag: null, blockCommentDepth: 0, atStatementStart: true, pendingSet: false };

    const inspectLine = (rawLine) => {
      // Windows pg_dump can produce CRCRLF for stored function sources that
      // already use CRLF. Treat trailing CRs as physical line endings only.
      const line = rawLine.replace(/\r+$/, "");
      if (targetSchema && /[\0\r]/.test(line)) throw new Error("Unexpected control byte in database dump");
      if (inCopyData) {
        if (line === "\\.") inCopyData = false;
        return rawLine;
      }
      const startedClean = !sqlState.inSingleQuote && !sqlState.inDoubleQuote && !sqlState.dollarTag && sqlState.blockCommentDepth === 0;
      const isAllowedRestrictLine = startedClean && ALLOWED_PSQL_META_LINE.test(line);
      const ends = [];
      scanSqlLineForMetaCommands(line, sqlState, targetSchema ? ends : null);
      const endedClean = !sqlState.inSingleQuote && !sqlState.inDoubleQuote && !sqlState.dollarTag && sqlState.blockCommentDepth === 0;
      if (targetSchema) {
        if (isAllowedRestrictLine) {
          if (statement.trim()) throw new Error("Unexpected dump meta-command inside SQL statement");
          return dropRestrictLines ? "" : rawLine;
        }
        if (!statement && startedClean && /^[ \t]*(?:--|$)/.test(line)) return rawLine;
        let start = 0, out = "";
        for (const end of ends) {
          statement += line.slice(start, end + 1);
          const action = inspectDumpStatement(Buffer.from(statement, "latin1").toString("utf8"), targetSchema, enums, functions);
          if (action !== "drop") out += statement;
          statement = ""; start = end + 1;
          if (action === "copy") {
            if (line.slice(start).trim()) throw new Error("Unexpected SQL after COPY header");
            inCopyData = true;
          }
        }
        statement += line.slice(start) + "\n";
        if (statement.length > 4 * 1024 * 1024) throw new Error("Oversized dump statement");
        if (endedClean && /^[ \t\n]*(?:--[^\n]*)?\n$/.test(statement)) { out += statement.slice(0, -1); statement = ""; }
        // The caller supplies the physical newline. Do not synthesize one in
        // the middle of buffered literals or emit unvalidated SQL fragments.
        return out;
      }
      if (startedClean && endedClean && COPY_FROM_STDIN_LINE.test(line)) {
        inCopyData = true;
      }
      return dropRestrictLines && isAllowedRestrictLine ? "" : rawLine;
    };

    for await (const chunk of chunks) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const text = carry + buf.toString("latin1");
      let start = 0;
      let nl = text.indexOf("\n", start);
      let out = "";
      while (nl !== -1) {
        const rawLine = text.slice(start, nl);
        out += inspectLine(rawLine) + "\n";
        start = nl + 1;
        nl = text.indexOf("\n", start);
      }
      // Yield only complete lines that passed inspection; keep any unterminated
      // trailing fragment buffered until its newline or EOF is inspected.
      if (out.length > 0) {
        yield Buffer.from(out, "latin1");
      }
      carry = text.slice(start);
    }
    if (carry.length > 0) {
      yield Buffer.from(inspectLine(carry), "latin1");
    }
    if (targetSchema && (inCopyData || (statement && inspectDumpStatement(statement, targetSchema, enums, functions) !== "trivia"))) throw new Error("Incomplete database dump statement");
  };
}

export async function* rejectPsqlMetaCommands(chunks) {
  yield* createPsqlMetaCommandFilter({ dropRestrictLines: false })(chunks);
}

/** Stream through the same EOF check before psql commits or a read-only drill succeeds. */
export async function* checkedDatabaseDump(chunks) {
  let tail = "";
  for await (const chunk of chunks) {
    tail = (tail + chunk.subarray(-4096).toString("latin1")).slice(-4096);
    yield chunk;
  }
  if (!/^-- PostgreSQL database dump complete\r?$/m.test(tail)) throw new Error("Missing pg_dump completion marker");
}

async function verifySqlGzip(file, signal) {
  await pipeline(createReadStream(file), createGunzip(), rejectPsqlMetaCommands, checkedDatabaseDump, async (chunks) => {
    let head = "";
    for await (const chunk of chunks) {
      if (head.length < 8192) head += chunk.subarray(0, 8192 - head.length).toString("latin1");
    }
    if (!/PostgreSQL|SET |CREATE |DROP |COPY /i.test(head)) throw new Error("Expected PostgreSQL SQL dump");
  }, { signal });
}

/** @param {string} type @param {string} archive @param {AbortSignal} [lease] */
export async function verifyBackupPayload(type, archive, lease) {
  const timeout = AbortSignal.timeout(600_000);
  const signal = lease ? AbortSignal.any([lease, timeout]) : timeout;
  signal.throwIfAborted();
  if (type === "DATABASE") return verifySqlGzip(archive, signal);
  // tar can stop at its end-of-archive marker before reading the gzip trailer.
  await pipeline(createReadStream(archive), createGunzip(), new Writable({
    write(_chunk, _encoding, done) { done(); },
  }), { signal });
  const { databaseMember } = await inspectArchive(archive, signal);
  if (type === "FILES") {
    if (databaseMember) throw new Error("FILES archive contains a FULL database member");
    return;
  }
  if (type !== "FULL" || !databaseMember) throw new Error("Expected FULL archive with database.sql.gz");
  const staging = await fs.mkdtemp(path.join(runtimeOs().tmpdir(), "vch-drill-"));
  try {
    await verifySqlGzip(await extractDatabaseMember(archive, staging, databaseMember, signal), signal);
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
