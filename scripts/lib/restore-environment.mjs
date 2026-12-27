/** Resolve the installation's own environment and stage only the backup's encryption key. */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ENV_MEMBERS, RECOVERY_KEY_MEMBER } from "./backup-archive.mjs";
import { isComposeRestore, parseEnvFile, readEnvFile, resolveComposeDatabaseUrl, stableInstallRoot } from "./backup-common.mjs";
import { createBackupKeyCheck, matchesBackupKey, setRecoveryKey } from "./backup-key.mjs";
import { pathExists, targetEnvPath } from "./restore-file-overlay.mjs";

export const runtimeEnvPath = appDir => path.resolve(appDir, process.env.RUNTIME_ENV_FILE?.trim() || ".env.runtime");

/** Unlike backup, a missing explicitly named env file is fatal; without ENV_FILE, an explicit process DATABASE_URL is accepted (e.g. Compose recovery container). */
export async function loadEnvFile(appDir) {
  const file = targetEnvPath(appDir);
  const envFile = await readEnvFile(file);
  if (envFile) return envFile;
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
    return; // Compose injects the verified host key; container env files are not authoritative.
  }
  // Database-only restores and archives without key material retain the target's key.
  if (installKey && (databaseOnly || !key)) {
    if (!check) return;
    const local = (await loadEnvFile(appDir)).ENCRYPTION_KEY ?? process.env.ENCRYPTION_KEY;
    const runtime = (await readEnvFile(runtimeEnvPath(appDir)))?.ENCRYPTION_KEY ?? local;
    if (!local || !runtime || !matchesBackupKey(local, check) || (runtime !== local && !matchesBackupKey(runtime, check))) {
      throw new Error("Set ENCRYPTION_KEY in the installation and runtime files to the key used when this backup was made. Backups made before rotation need the old key.");
    }
    return;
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
  // Keep the literal safe for dotenv, systemd and shell-based installations.
  const quote = !key.includes("'") ? "'" : '"';
  if (/[\r\n\0]/.test(key) || (quote === '"' && /["\\$\x60]/.test(key))) {
    throw new Error("Archived ENCRYPTION_KEY requires manual installation before restore");
  }
  for (const name of ENV_MEMBERS) {
    const target = path.join(appDir, name);
    const previous = await fs.readFile(target, "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const current = previous === null ? undefined : parseEnvFile(previous).ENCRYPTION_KEY;
    const runtime = name === ".env.local" || name === ".env.runtime";
    if (current === key || !(sourceMembers.has(name) || current !== undefined || (runtime && previous !== null))) continue;
    const merged = setRecoveryKey(previous ?? "", quote + key + quote);
    if (parseEnvFile(merged).ENCRYPTION_KEY !== key) throw new Error(`Cannot merge the encryption key into ${name}`);
    await fs.writeFile(path.join(staging, name), merged, { mode: 0o600 });
  }
  // On Windows versioned installs (<root>/.vch-releases/current), merge the
  // recovered ENCRYPTION_KEY into <root>/.env.local's OWN current contents so
  // post-publish edits to the canonical root file are never reverted by the
  // release copy.
  const installRoot = stableInstallRoot(appDir);
  if (installRoot !== path.resolve(appDir)) {
    const rootEnvPath = path.join(installRoot, ".env.local");
    const previousRoot = await fs.readFile(rootEnvPath, "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const currentRoot = previousRoot === null ? undefined : parseEnvFile(previousRoot).ENCRYPTION_KEY;
    if (currentRoot !== key && (sourceMembers.has(".env.local") || currentRoot !== undefined || previousRoot !== null)) {
      const mergedRoot = setRecoveryKey(previousRoot ?? "", quote + key + quote);
      if (parseEnvFile(mergedRoot).ENCRYPTION_KEY !== key) throw new Error("Cannot merge the encryption key into install root .env.local");
      const rootEnvDir = `${staging}-install-root-env`;
      await fs.mkdir(rootEnvDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(rootEnvDir, ".env.local"), mergedRoot, { mode: 0o600 });
    }
  }
}
