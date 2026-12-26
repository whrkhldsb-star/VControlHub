/** Shared backup and restore runtime, including Windows hosts without bash or GNU utilities. */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

/** Not imported: Next's trace of the app would follow tmpdir() and homedir() into the folders of the building host. */
export const runtimeOs = () => process.getBuiltinModule("node:os");
export const IS_WINDOWS = process.platform === "win32";
export const isComposeRestore = () => process.env.VCONTROLHUB_DEPLOY_MODE?.toLowerCase() === "compose";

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

/** The supported versions, newest first: an older client refuses to dump a newer server. */
const PG_MAJORS = ["18", "17", "16", "15", "14"];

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
    dirs.push(...PG_MAJORS.map((major) => path.join(programFiles, "PostgreSQL", major, "bin")));
  } else {
    dirs.push(...PG_MAJORS.map((major) => `/usr/lib/postgresql/${major}/bin`), "/usr/local/bin", "/usr/bin");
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

/** The shared backup volume persists across Compose recovery containers. */
export function restoreControlDirectory(appDir) {
  if (isComposeRestore() && process.env.VCH_RESTORE_LOCK_DIR) return process.env.VCH_RESTORE_LOCK_DIR;
  return stableInstallRoot(appDir);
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

export function pgDumpSchemaArgs(schema = "public") {
  const effective = typeof schema === "string" && schema.trim() ? schema.trim() : "public";
  return ["--schema", '"' + effective.replaceAll('"', '""') + '"'];
}

export function applicationSchema(env) {
  const effectiveUrl = resolveComposeDatabaseUrl(env);
  const schema = (effectiveUrl && new URL(effectiveUrl).searchParams.get("schema")) || "public";
  if (Buffer.byteLength(schema) > 63 || /[\0-\x1f\x7f]/.test(schema) || /^pg_|^information_schema$/i.test(schema)) throw new Error("Invalid application schema");
  return schema;
}
