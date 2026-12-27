// On an offline installation, keep each overwritten file on its original
// filesystem until the app and history overlays have both succeeded.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ENV_MEMBERS } from "./backup-archive.mjs";
import { fileVersionDir, makeLogger, readEnvFile, restoreControlDirectory, stableInstallRoot } from "./backup-common.mjs";
import { cleanupPath, existing, finishJournal, identity, journalPath, temporaryNames } from "./restore-file-journal.mjs";

const { log } = makeLogger("restore");

export function targetEnvPath(appDir) {
  return path.resolve(appDir, process.env.ENV_FILE?.trim() || ".env.local");
}

export async function pathExists(target) {
  try { await fs.access(target); return true; } catch { return false; }
}

async function destinations(appDir) {
  const env = await readEnvFile(targetEnvPath(appDir));
  return {
    app: path.resolve(appDir), install: stableInstallRoot(appDir),
    history: fileVersionDir({ ...process.env, ...env, APP_DIR: appDir }),
  };
}

/**
 * Called with the offline lock held, before reading the target key or starting a new database import.
 * @param {string} appDir
 * @param {{ journalDir?: string, verifyOffline?: () => Promise<void> }} options
 */
export async function recoverFileOverlays(appDir, { journalDir = restoreControlDirectory(appDir), verifyOffline } = {}) {
  for (const file of [journalPath(journalDir), cleanupPath(journalDir)]) {
    const journal = await existing(file);
    if (!journal) continue;
    if (!journal.isFile()) throw new Error("Unsafe restore journal: " + file);
    await verifyOffline?.();
    await finishJournal(file, await destinations(appDir));
    log("Recovered a previous file overlay");
  }
}

// Preserve the ownership of this installation. The archive never chooses a user or group.
async function setMetadata(target, previous, directory, environment = false, installation) {
  if (typeof process.getuid !== "function") return;
  const parent = previous ?? await fs.stat(path.dirname(target));
  // Old root-run installs can have root-owned uploads under a service-owned
  // installation. Give new data to that service, preserving explicit owners.
  const owner = !previous && !environment && parent.uid === 0 && installation?.uid ? installation : parent;
  const mode = previous ? Number(previous.mode) & (environment ? 0o640 : 0o777)
    : directory ? parent.mode & 0o770 : environment ? 0o600 : null;
  const handle = await fs.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (process.getuid() === 0) await handle.chown(Number(owner.uid), Number(owner.gid));
    if (mode !== null) await handle.chmod(mode);
  } finally { await handle.close(); }
}

async function saveOriginal(target, saved, previous) {
  try {
    await fs.link(target, saved);
  } catch (error) {
    if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "ENOSYS"].includes(error.code)) throw error;
    // Some removable volumes do not implement hard links.
    await fs.copyFile(target, saved, fs.constants.COPYFILE_EXCL);
    await setMetadata(saved, previous, false);
  }
  return identity(await existing(saved));
}

async function replaceFile(file, target, location, record, installation) {
  const previous = await existing(target);
  if (previous && !previous.isFile()) throw new Error("Cannot overwrite a non-regular restore target: " + target);
  const token = randomUUID();
  const before = identity(previous);
  const { staged, saved } = temporaryNames(target, token);
  await record({ ...location, token, before });
  await fs.copyFile(file, staged, fs.constants.COPYFILE_EXCL);
  await setMetadata(staged, previous, false, ENV_MEMBERS.includes(path.basename(target)), installation);
  const backup = previous ? await saveOriginal(target, saved, previous) : null;
  const after = identity(await existing(staged));
  if (!after || identity(await existing(target)) !== before) throw new Error("Restore target changed: " + target);
  await record({ token, after, saved: backup });
  // A process death leaves the complete old file or the complete replacement at its public name.
  await fs.rename(staged, target);
}

async function copyDirectory(source, root, area, name, record, installation) {
  const destination = path.join(root, name);
  const info = await existing(destination);
  if (info && !info.isDirectory()) throw new Error("Restore target is not a directory: " + destination);
  if (!info) {
    if (!name) await fs.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
    await fs.mkdir(destination, { mode: 0o700 });
    await record({ area, root, name, directory: identity(await existing(destination)) });
    await setMetadata(destination, null, true, false, installation);
  }

  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const file = path.join(source, entry.name);
    const member = path.join(name, entry.name);
    if (entry.isDirectory()) {
      await copyDirectory(file, root, area, member, record, installation);
    } else if (entry.isFile()) {
      await replaceFile(file, path.join(root, member), { area, root, name: member }, record, installation);
    } else {
      throw new Error("Cannot restore a non-regular file: " + file);
    }
  }
}

/** Merge files into the installation, leaving unrelated files alone. */
export async function applyStagedFiles(staging, appDir, journalDir = restoreControlDirectory(appDir)) {
  const roots = await destinations(appDir);
  const versions = staging + "-file-versions";
  const rootEnvDir = staging + "-install-root-env";
  const restoreHistory = await existing(versions);
  const file = journalPath(journalDir);
  const cleanup = cleanupPath(journalDir);
  if (await existing(cleanup)) throw new Error("Previous restore cleanup pending: " + cleanup);
  const journal = await fs.open(file, "wx", 0o600);
  const record = change => journal.writeFile(JSON.stringify(change) + "\n");
  try {
    const installation = process.getuid?.() === 0 ? await fs.stat(roots.app) : undefined;
    await copyDirectory(staging, roots.app, "app", "", record, installation);
    if (roots.install !== roots.app && await existing(path.join(rootEnvDir, ".env.local"))) {
      await copyDirectory(rootEnvDir, roots.install, "install", "", record);
    }
    if (restoreHistory) await copyDirectory(versions, roots.history, "history", "", record, installation);
    // The name is the commit point. Other installers can check it without reading private receipts.
    await journal.close();
    await fs.rename(file, cleanup);
  } catch (error) {
    await journal.close();
    try {
      await finishJournal(file, roots);
    } catch (rollbackError) {
      throw new Error(error.message + ". " + rollbackError.message, { cause: error });
    }
    throw error;
  }
  // Publication is committed. Cleanup can be retried without skipping the database upgrade.
  try {
    await finishJournal(cleanup, roots);
  } catch (error) {
    console.warn("[restore] Files committed. Cleanup pending: " + error.message);
  }
  if (restoreHistory) log("File history restored to " + roots.history);
  log("Files restored to " + appDir);
}
