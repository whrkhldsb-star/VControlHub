// On an offline installation, keep each overwritten file on its original
// filesystem until the app and history overlays have both succeeded.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ENV_MEMBERS } from "./backup-archive.mjs";
import { fileVersionDir, makeLogger, readEnvFile, stableInstallRoot } from "./backup-common.mjs";

const { log } = makeLogger("restore");

async function existing(target) {
  return fs.lstat(target).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

export async function applyFileOverlays(overlays) {
  const changes = [];
  // On a protected install, the checkout and env files belong to root but the
  // data roots belong to the service user. Keep each target's access boundary
  // inside the rollback window; never trust account IDs from the archive.
  async function setMetadata(target, previous, directory) {
    if (typeof process.getuid !== "function") return;
    const parent = await fs.stat(path.dirname(target));
    const owner = previous ?? parent;
    const mode = previous ? previous.mode & (ENV_MEMBERS.includes(path.basename(target)) ? 0o640 : 0o777)
      : directory ? parent.mode & 0o770 : null;
    const handle = await fs.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      if (process.getuid() === 0) await handle.chown(owner.uid, owner.gid);
      if (mode !== null) await handle.chmod(mode);
    } finally { await handle.close(); }
  }
  async function ensureDirectory(target) {
    const info = await existing(target);
    if (info?.isDirectory()) return;
    if (info) throw new Error(`Restore target is not a directory: ${target}`);
    await ensureDirectory(path.dirname(target));
    await fs.mkdir(target, { mode: 0o700 });
    changes.push({ target, directory: true });
    await setMetadata(target, null, true);
  }

  async function copyDirectory(source, destination) {
    await ensureDirectory(destination);
    for (const entry of await fs.readdir(source, { withFileTypes: true })) {
      const file = path.join(source, entry.name);
      const target = path.join(destination, entry.name);
      if (entry.isDirectory()) {
        await copyDirectory(file, target);
        continue;
      }
      const previous = await existing(target);
      if (!entry.isFile() || (previous && !previous.isFile())) throw new Error(`Cannot overwrite a non-regular restore target: ${target}`);
      let saved = null;
      if (previous) {
        saved = path.join(destination, `.vch-restore-${randomUUID()}`);
        await fs.rename(target, saved);
      }
      changes.push({ target, saved });
      await fs.copyFile(file, target, fs.constants.COPYFILE_EXCL);
      await setMetadata(target, previous, false);
    }
  }

  try {
    for (const { source, destination } of overlays) await copyDirectory(source, destination);
  } catch (error) {
    const failures = [];
    for (const { target, saved, directory } of changes.reverse()) {
      try {
        if (directory) await fs.rmdir(target);
        else {
          await fs.rm(target, { force: true });
          if (saved) await fs.rename(saved, target);
        }
      } catch (rollbackError) {
        failures.push(`${target}: ${rollbackError.message}`);
      }
    }
    if (failures.length) throw new Error(`File rollback incomplete after ${error.message}: ${failures.join(", ")}`);
    throw error;
  }
  for (const { saved } of changes) if (saved) await fs.unlink(saved);
  return changes.map(({ target }) => target);
}

export function targetEnvPath(appDir) {
  return path.resolve(appDir, process.env.ENV_FILE?.trim() || ".env.local");
}
export async function pathExists(target) {
  try { await fs.access(target); return true; } catch { return false; }
}

/**
 * Overlay the staged files onto appDir. This merges: files created after the
 * backup are kept, files in the backup overwrite their current versions.
 */
export async function applyStagedFiles(staging, appDir) {
  const versions = `${staging}-file-versions`;
  const overlays = [{ source: staging, destination: appDir }];
  const installRoot = stableInstallRoot(appDir);
  const rootEnvDir = `${staging}-install-root-env`;
  if (installRoot !== path.resolve(appDir) && await pathExists(path.join(rootEnvDir, ".env.local"))) {
    overlays.push({ source: rootEnvDir, destination: installRoot });
  }
  let historyTarget;
  if (await pathExists(versions)) {
    const envFile = (await readEnvFile(targetEnvPath(appDir))) ?? {};
    historyTarget = fileVersionDir({ ...process.env, ...envFile, APP_DIR: appDir });
    overlays.push({ source: versions, destination: historyTarget });
  }
  await applyFileOverlays(overlays);
  if (historyTarget) {
    log(`File history restored to ${historyTarget}`);
  }
  log(`Files restored to ${appDir}`);
}
