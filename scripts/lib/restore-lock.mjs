/** The lock of an installation that only one offline restore may hold. */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { isComposeRestore, restoreControlDirectory, runtimeOs } from "./backup-common.mjs";
import { existing, journalPath } from "./restore-file-journal.mjs";

// flock operates on the inherited open file description. The parent retains
// the descriptor until the restore ends; SIGKILL/container exit releases it.
// Never unlink the inode: every recovery container must lock the same file.
export async function acquireComposeLock({ shared = false } = {}) {
  const dir = process.env.VCH_RESTORE_LOCK_DIR;
  if (!dir || !path.isAbsolute(dir)) throw new Error("Configure VCH_RESTORE_LOCK_DIR on the shared Compose backup volume");
  const fd = await fs.open(path.join(dir, ".restore.flock"), "a", 0o600);
  const result = spawnSync("flock", [shared ? "-sn" : "-xn", "3"], { stdio: ["ignore", "ignore", "inherit", fd.fd] });
  if (result.error || result.status !== 0) {
    await fd.close();
    throw new Error("Cannot acquire the Compose restore lock. Check flock is installed and conflicting services or restores have stopped.");
  }
  return () => fd.close();
}

/** A dead owner can leave files half published. Only an offline retry can undo that journal. */
export async function assertBackupAllowed(appDir, lockRoot) {
  if (await hasLiveRestoreLock(appDir) || (lockRoot !== path.resolve(appDir) && await hasLiveRestoreLock(lockRoot))) {
    throw new Error("An installation restore is in progress (.restore.lock exists); refusing to run backup");
  }
  const file = journalPath(restoreControlDirectory(appDir));
  if (await existing(file)) throw new Error("Finish the interrupted offline restore before backing up: " + file);
}

export async function runBackupWithRestoreLock(backup) {
  // The Compose service and recovery containers have independent PID namespaces.
  if (!isComposeRestore() || !process.env.VCH_RESTORE_LOCK_DIR) return backup();
  const release = await acquireComposeLock({ shared: true });
  try { return await backup(); }
  finally { await release(); }
}

/**
 * The offline runner locks the target installation. Two concurrent restores
 * would otherwise overwrite the same database and file tree.
 *
 * The lock lives in the target installation's real directory and is removed
 * on exit. mkdir is atomic on every platform. The owner file lets a
 * lock left behind by a killed process on this host be reclaimed; a live owner
 * is never displaced.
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
  const stat = await existing(lockDir);
  if (!stat) return false;
  const owner = await lockOwner(lockDir);
  return !staleOwner(owner);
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
