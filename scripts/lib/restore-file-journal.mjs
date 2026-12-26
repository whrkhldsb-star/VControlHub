// Write-ahead receipts live beside the installation lock, never in the disposable extraction tree.
// The restore lock excludes a second writer until rollback or committed cleanup has finished.
import fs from "node:fs/promises";
import path from "node:path";
import { ENV_MEMBERS, RESTORE_DATA_ROOTS } from "./backup-archive.mjs";
import { restoreFileNames } from "./restore-file-names.mjs";

export const journalPath = directory => path.join(directory, ".restore-files.jsonl");
const cleanupName = ".restore-cleanup.jsonl";
export const cleanupPath = directory => path.join(directory, cleanupName);

export async function existing(target) {
  return fs.lstat(target, { bigint: true }).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

export function identity(info) {
  if (!info) return null;
  const id = [info.dev, info.ino];
  if (info.isFile()) id.push(info.size, info.mtimeNs);
  return id.join(":");
}

export function temporaryNames(target, token) {
  const directory = path.dirname(target);
  const { staged, saved } = restoreFileNames(token);
  return { staged: path.join(directory, staged), saved: path.join(directory, saved) };
}

// A privileged retry takes its roots from the installation again. A receipt can name only a member
// of a configured data tree or a known environment file, never a replacement root or an arbitrary path.
function resolveTarget(roots, change) {
  const { area, root, name, token } = change;
  const parts = typeof name === "string" && name ? name.split(path.sep) : [];
  const allowed = (area === "history" && (name || change.directory))
    || (area === "install" && name === ".env.local")
    || (area === "app" && (ENV_MEMBERS.includes(name) || RESTORE_DATA_ROOTS.includes(parts[0])));
  if (!allowed || !root || root !== roots[area] || typeof name !== "string" ||
      parts.some(part => !part || part === "." || part === ".." || /[\\/]/.test(part) ||
        (process.platform === "win32" && /[:]|[. ]$/.test(part))) ||
      (!change.directory && !/^[a-f0-9-]{36}$/.test(token))) {
    throw new Error("Invalid restore receipt or changed installation root");
  }
  return path.join(root, name);
}

async function checkParents(root, target) {
  let current = root;
  const parts = path.relative(root, target).split(path.sep);
  for (const part of parts) {
    const info = await existing(current);
    if (info && !info.isDirectory()) throw new Error("Restore directory changed: " + current);
    current = path.join(current, part);
  }
}

async function undoPublication(target, saved, change) {
  const current = await existing(target);
  const id = identity(current);
  // A crash can leave the old name in place or interrupt the rollback itself.
  if (id === change.before || id === change.saved) return;
  if (!current?.isFile() || id !== change.after) throw new Error("Published file changed: " + target);
  if (!change.before) return fs.unlink(target);
  const original = await existing(saved);
  if (!original?.isFile() || identity(original) !== change.saved) throw new Error("Saved file changed: " + saved);
  await fs.rename(saved, target);
}

async function removeIfPresent(name) {
  await fs.unlink(name).catch(error => { if (error.code !== "ENOENT") throw error; });
}

async function finishChange(roots, change, committed) {
  // Every stage has been renamed at commit. Only replacements leave an old name behind.
  if (committed && !change.before) return;
  const target = resolveTarget(roots, change);
  await checkParents(change.root, target);
  if (change.directory) {
    const current = await existing(target);
    if (!current) return;
    if (!current.isDirectory() || identity(current) !== change.directory) throw new Error("Restore directory changed: " + target);
    return fs.rmdir(target);
  }
  const { staged, saved } = temporaryNames(target, change.token);
  if (!committed && change.after) await undoPublication(target, saved, change);
  if (!committed) await removeIfPresent(staged);
  if (change.before) await removeIfPresent(saved);
}

async function readJournal(file) {
  const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error("Unsafe restore journal: " + file);
    }
    const text = await handle.readFile("utf8");
    // An interrupted append has no newline. Its corresponding rename has not been issued yet.
    const records = text.split("\n").slice(0, -1).map(line => JSON.parse(line));
    // Older journals marked commit with a final record instead of renaming the journal.
    const legacyCommit = records.at(-1)?.commit === true;
    if (legacyCommit) records.pop();
    const committed = legacyCommit || path.basename(file) === cleanupName;
    const changes = [];
    for (const record of records) {
      if (record.after) {
        const change = changes.at(-1);
        if (!change?.token || change.token !== record.token || change.after) throw new Error("Invalid restore publication receipt");
        change.after = record.after;
        change.saved = record.saved;
      } else changes.push(record);
    }
    return { changes, committed };
  } finally { await handle.close(); }
}

export async function finishJournal(file, roots) {
  const { changes, committed } = await readJournal(file);
  const failures = [];
  for (const change of changes.reverse()) {
    try {
      await finishChange(roots, change, committed);
    } catch (error) {
      failures.push(error.message);
    }
  }
  if (failures.length) {
    const action = committed ? "cleanup" : "rollback";
    throw new Error("File " + action + " incomplete, retained " + file + ": " + failures.join(", "));
  }
  await fs.unlink(file);
}
