import { access, constants, readdir } from "node:fs/promises";
import path from "node:path";

import { UPLOAD_DIR } from "@/lib/image-bed/constants";
import { backupDir, fileVersionDir } from "@/lib/runtime/data-dirs";

/** One that does not exist yet is made on first use: whether that works is up to its nearest parent. */
async function writable(directory: string): Promise<boolean> {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    try {
      await access(current, constants.W_OK | constants.X_OK);
      return true;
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
  const nodes = await readdir(versions, { withFileTypes: true }).catch(() => []);
  const directories = [
    backupDir(projectRoot), UPLOAD_DIR, versions,
    ...nodes.filter((entry) => entry.isDirectory()).map((entry) => path.join(versions, entry.name)),
  ];
  const refused: string[] = [];
  for (const directory of directories) {
    // The advice is for a whole directory: what lies in one already named needs no line of its own.
    if (!refused.some((parent) => directory.startsWith(parent + path.sep)) && !await writable(directory)) refused.push(directory);
  }
  return refused;
}
