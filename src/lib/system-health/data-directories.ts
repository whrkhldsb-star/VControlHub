import { access, constants, readdir, stat } from "node:fs/promises";
import path from "node:path";

import { createLimiter } from "@/lib/concurrency/limiter";
import { UPLOAD_DIR } from "@/lib/image-bed/constants";
import { backupDir, fileVersionDir } from "@/lib/runtime/data-dirs";

/** One that does not exist yet is made on first use: whether that works is up to its nearest parent. */
async function writable(directory: string): Promise<boolean> {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    try {
      await access(current, constants.W_OK | constants.X_OK);
      return (await stat(current)).isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || current === path.dirname(current)) return false;
    }
  }
}

/**
 * The directories for the platform's own data that this process cannot write to. What it has to keep there is lost
 * with nothing but a line in the log: a file is saved without its history, a backup fails at night. Services that once
 * ran as root leave such directories behind, the file history's one for each storage node.
 */
export async function unwritableDataDirectories(projectRoot: string): Promise<string[]> {
  const versions = fileVersionDir();
  const roots = [...new Set([backupDir(projectRoot), UPLOAD_DIR, versions])];
  const refused: string[] = [];
  for (const root of roots) {
    if (!refused.some(parent => root.startsWith(parent + path.sep)) && !await writable(root)) refused.push(root);
  }
  if (refused.some(parent => versions === parent || versions.startsWith(parent + path.sep))) return refused;

  // The history can contain thousands of independent node directories. Bound filesystem
  // concurrency and keep each failure independent of how many siblings already failed.
  const nodes = await readdir(versions, { withFileTypes: true }).catch(() => []);
  const limit = createLimiter(8);
  const directories = nodes.filter(entry => entry.isDirectory()).map(entry => path.join(versions, entry.name));
  const results = await Promise.all(directories.map(directory => limit(() => writable(directory))));
  return refused.concat(directories.filter((_, index) => !results[index]));
}
