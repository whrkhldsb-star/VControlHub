/** Resolve the installation's own environment and stage only the backup's encryption key. */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ENV_MEMBERS, RECOVERY_KEY_MEMBER } from "./backup-archive.mjs";
import { isComposeRestore, parseEnvFile, resolveComposeDatabaseUrl, stableInstallRoot } from "./backup-common.mjs";
import { createBackupKeyCheck, matchesBackupKey, setRecoveryKey } from "./backup-key.mjs";
import { pathExists, targetEnvPath } from "./restore-file-overlay.mjs";

const runtimeEnvPath = appDir => path.resolve(appDir, process.env.RUNTIME_ENV_FILE?.trim() || ".env.runtime");

async function readOptionalFile(file) {
  return fs.readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

export async function loadRuntimeEnv(appDir) {
  return parseEnvFile(await readOptionalFile(runtimeEnvPath(appDir)) ?? "");
}

// The runner canonicalizes appDir. Absolute configuration paths may still use a Windows short name.
async function configuredPath(file) {
  return fs.realpath(file).catch(error => {
    if (error.code === "ENOENT") return file;
    throw error;
  });
}

/** Unlike backup, a missing explicitly named env file is fatal; without ENV_FILE, an explicit process DATABASE_URL is accepted (e.g. Compose recovery container). */
export async function loadEnvFile(appDir) {
  const file = targetEnvPath(appDir);
  const content = await readOptionalFile(file);
  if (content !== null) return parseEnvFile(content);
  if (!process.env.ENV_FILE?.trim() && resolveComposeDatabaseUrl(process.env)) {
    return {};
  }
  throw new Error(`Missing env file: ${file}`);
}

// Verify the backup key before any database write. Only that key belongs in the target's own environment.
export async function prepareRecoveryEnvironment(staging, appDir, installKey, { encryptionKeyCheck, databaseOnly } = {}) {
  let key;
  const sourceMembers = new Set();
  const recoveryKeyFile = path.join(staging, RECOVERY_KEY_MEMBER);
  if (await pathExists(recoveryKeyFile)) {
    const parsed = JSON.parse(await fs.readFile(recoveryKeyFile, "utf8"));
    await fs.unlink(recoveryKeyFile);
    if (typeof parsed?.key === "string" && parsed.key.trim()) {
      const expectedSha = typeof parsed.sha256 === "string" ? parsed.sha256.toLowerCase() : "";
      if (expectedSha && createHash("sha256").update(parsed.key).digest("hex") !== expectedSha) {
        throw new Error("Archived recovery encryption key checksum mismatch");
      }
      key = parsed.key;
    }
  }
  for (const name of ENV_MEMBERS) {
    const file = path.join(staging, name);
    if (!(await pathExists(file))) continue;
    const value = parseEnvFile(await fs.readFile(file, "utf8")).ENCRYPTION_KEY;
    if (value) {
      if (!key) key = value;
      sourceMembers.add(name);
    }
    await fs.unlink(file);
  }
  // Unknown dotenv variants could otherwise override connection settings.
  for (const name of await fs.readdir(staging)) {
    if (/^\.env(?:$|\.)/i.test(name)) await fs.rm(path.join(staging, name), { recursive: true, force: true });
  }
  if (key && encryptionKeyCheck && !matchesBackupKey(key, encryptionKeyCheck)) {
    throw new Error("Archived ENCRYPTION_KEY does not match the backup manifest");
  }
  const check = encryptionKeyCheck ?? (key && createBackupKeyCheck(key));
  if (installKey && isComposeRestore()) {
    const runtime = process.env.ENCRYPTION_KEY;
    if (!runtime || !check || !matchesBackupKey(runtime, check)) {
      throw new Error("Cannot verify ENCRYPTION_KEY. Set it in the host Compose .env (or its overriding shell environment) to the key used when this backup was made, including the old key for backups made before rotation. Retry before starting app.");
    }
    return runtime; // Compose injects the verified host key.
  }
  // Database-only restores and archives without key material retain the target's key.
  if (installKey && (databaseOnly || !key)) {
    if (!check) return;
    const local = (await loadEnvFile(appDir)).ENCRYPTION_KEY ?? process.env.ENCRYPTION_KEY;
    const runtime = (await loadRuntimeEnv(appDir)).ENCRYPTION_KEY ?? local;
    if (!local || !runtime || !matchesBackupKey(local, check) || (runtime !== local && !matchesBackupKey(runtime, check))) {
      throw new Error("Set ENCRYPTION_KEY in the installation and runtime files to the key used when this backup was made. Backups made before rotation need the old key.");
    }
    return local;
  }
  // A split restore installs archived key material only on explicit request.
  if (!installKey) {
    const expected = process.env.RESTORE_DATABASE_KEY_SHA256;
    if (expected === undefined) return;
    if (!key || !/^[a-f0-9]{64}$/i.test(expected) || createHash("sha256").update(key).digest("hex") !== expected.toLowerCase()) {
      throw new Error("Archived encryption key does not match RESTORE_DATABASE_KEY_SHA256");
    }
  }
  if (!key) return;
  await stageRecoveryKey(staging, await fs.realpath(appDir), key, sourceMembers, installKey);
  return key;
}

async function stageRecoveryKey(staging, appDir, key, sourceMembers, restoringDatabase) {
  // Keep the literal safe for dotenv, systemd and shell-based installations.
  const quote = !key.includes("'") ? "'" : '"';
  if (/[\r\n\0]/.test(key) || (quote === '"' && /["\\$\x60]/.test(key))) {
    throw new Error("Archived ENCRYPTION_KEY requires manual installation before restore");
  }
  const targets = ENV_MEMBERS.map(name => ({ name, file: path.join(appDir, name), output: staging }));
  // A versioned Windows install reads the root file. Preserve edits made there after publication.
  const installRoot = stableInstallRoot(appDir);
  if (installRoot !== path.resolve(appDir)) {
    targets.push({ name: ".env.local", file: path.join(installRoot, ".env.local"), output: staging + "-install-root-env" });
  }
  const local = await configuredPath(targetEnvPath(appDir));
  const runtime = await configuredPath(runtimeEnvPath(appDir));
  let localCovered = false;
  let runtimeCovered = false;
  for (const { name, file, output } of targets) {
    const previous = await readOptionalFile(file);
    const current = previous === null ? undefined : parseEnvFile(previous).ENCRYPTION_KEY;
    const isLocal = path.relative(file, local) === "";
    const isRuntime = path.relative(file, runtime) === "";
    const active = isLocal || isRuntime || name === ".env.local" || name === ".env.runtime";
    if (current === undefined && !sourceMembers.has(name) && !(active && previous !== null)) continue;
    localCovered ||= isLocal;
    runtimeCovered ||= isRuntime;
    if (current === key) continue;
    if (previous !== null && !(await fs.lstat(file)).isFile()) throw new Error(`Cannot replace a non-regular environment file: ${file}`);
    const merged = setRecoveryKey(previous ?? "", quote + key + quote);
    if (parseEnvFile(merged).ENCRYPTION_KEY !== key) throw new Error(`Cannot merge the encryption key into ${name}`);
    if (output !== staging) await fs.mkdir(output, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(output, name), merged, { mode: 0o600 });
  }
  // A files-only operation already checked the operator's explicit database fingerprint.
  if (!restoringDatabase) return;
  // A process variable or a custom file outside the journal has to supply the right key itself.
  const installed = localCovered ? key : (await loadEnvFile(appDir)).ENCRYPTION_KEY ?? process.env.ENCRYPTION_KEY;
  const override = runtimeCovered ? key : (await loadRuntimeEnv(appDir)).ENCRYPTION_KEY;
  if (override !== undefined && override !== key) {
    throw new Error("Set ENCRYPTION_KEY in the custom RUNTIME_ENV_FILE to the backup key before restoring");
  }
  if ((installed ?? override) !== key) {
    throw new Error("Set ENCRYPTION_KEY in the custom ENV_FILE or process environment to the backup key before restoring");
  }
}
