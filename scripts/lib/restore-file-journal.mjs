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

// Read receipts backwards to undo children before directories and later writes before earlier ones.
// Keep a split line as bytes until complete, even when a block ends in the middle of a UTF-8 character.
async function* reverseChanges(handle, size) {
  const buffer = Buffer.alloc(128 * 1024);
  let fragment = Buffer.alloc(0);
  let publication;
  while (size > 0) {
    const length = Math.min(size, buffer.length);
    size -= length;
    const { bytesRead } = await handle.read(buffer, 0, length, size);
    if (bytesRead !== length) throw new Error("Restore journal changed during recovery");
    const block = Buffer.concat([buffer.subarray(0, length), fragment]);
    const start = size === 0 ? 0 : block.indexOf(10) + 1;
    if (size && !start) {
      fragment = block;
      continue;
    }
    fragment = block.subarray(0, start);
    const lines = block.toString("utf8", start).split("\n");
    // The part after the final newline is empty or an incomplete append made before rename.
    for (let i = lines.length - 2; i >= 0; i--) {
      const change = JSON.parse(lines[i]);
      if (change.after) {
        if (publication || !change.token) throw new Error("Invalid restore publication receipt");
        publication = change;
        continue;
      }
      if (publication) {
        if (publication.token !== change.token) throw new Error("Invalid restore publication receipt");
        change.after = publication.after;
        change.saved = publication.saved;
        publication = undefined;
      }
      yield change;
    }
  }
  if (publication) throw new Error("Invalid restore publication receipt");
}

export async function finishJournal(file, roots) {
  const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error("Unsafe restore journal: " + file);
    }
    // Check the entire journal before touching files. Older runners appended a final commit record.
    let committed = path.basename(file) === cleanupName;
    let newest = true;
    for await (const change of reverseChanges(handle, info.size)) {
      if (change.commit === true) {
        if (!newest) throw new Error("Misplaced restore commit record");
        committed = true;
      } else resolveTarget(roots, change);
      newest = false;
    }
    let firstFailure;
    let failures = 0;
    for await (const change of reverseChanges(handle, info.size)) {
      if (change.commit === true) continue;
      try {
        await finishChange(roots, change, committed);
      } catch (error) {
        firstFailure ??= error.message;
        failures++;
      }
    }
    if (failures) {
      const action = committed ? "cleanup" : "rollback";
      throw new Error("File " + action + " incomplete, retained " + file + " (" + failures + " failed): " + firstFailure);
    }
  } finally { await handle.close(); }
  await fs.unlink(file);
}
