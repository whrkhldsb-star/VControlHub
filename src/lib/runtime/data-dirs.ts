/** Where the platform keeps its own data on this host. The directory of a storage node belongs to the node. */
import path from "node:path";

import { config } from "@/lib/config/env";

import { defaultDataRoot } from "./platform-paths";

/** The bodies of the file history (`FILE_VERSION_DIR`). */
export function fileVersionDir(): string {
  return config.fileVersion.dir || path.join(defaultDataRoot(), "file-versions");
}

/** Backups and migration packages (`BACKUP_DIR`). */
export function backupDir(projectRoot: string): string {
  return config.storage.backupDir || path.join(projectRoot, "backups");
}
