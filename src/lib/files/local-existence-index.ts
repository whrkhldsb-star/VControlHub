import { readdir } from "node:fs/promises";
import path from "node:path";
import type { StorageFileNode } from "@/lib/storage/file-content";
import { resolveManagedLocalEntryPath } from "@/lib/storage/fs-backend";
import { expandStorageBasePath, isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";

/**
 * Per-directory name index for LOCAL nodes: one `readdir` per distinct parent
 * directory answers "does this path exist?" for every candidate/destination
 * inside it, replacing one lstat (or one remote stat round-trip) per path —
 * the destination-probe loop alone could stat the same directory hundreds of
 * times. Listings are loaded lazily and cached; a path is only ever probed
 * before the copy creates that exact name, and names within one copy are
 * unique, so cache staleness cannot flip an answer.
 */
export class LocalExistenceIndex {
  private readonly dirs = new Map<string, Promise<Set<string>>>();
  private readonly caseInsensitive: boolean;

  constructor(private readonly node: StorageFileNode) {
    this.caseInsensitive = isCaseInsensitiveStorageNode(node);
  }

  exists(relativePath: string): Promise<boolean> {
    const dir = path.posix.dirname(relativePath);
    const dirKey = this.caseInsensitive ? dir.toLowerCase() : dir;
    let names = this.dirs.get(dirKey);
    if (!names) {
      names = this.loadDir(dir);
      this.dirs.set(dirKey, names);
    }
    const base = path.posix.basename(relativePath);
    const lookup = this.caseInsensitive ? base.toLowerCase() : base;
    return names.then((set) => set.has(lookup));
  }

  private async loadDir(relativeDir: string): Promise<Set<string>> {
    // The storage root is the parent of a top-level name ("." or ""), and it is not a "relative path" to the
    // containment check: asking it to resolve "." failed every copy to the top level of a LOCAL node.
    const isRoot = relativeDir === "." || relativeDir === "";
    const resolved = isRoot
      ? { absolutePath: path.resolve(expandStorageBasePath(this.node.basePath)) }
      : await resolveManagedLocalEntryPath({
          basePath: this.node.basePath,
          relativePath: relativeDir,
        });
    try {
      const entries = await readdir(resolved.absolutePath);
      return new Set(this.caseInsensitive ? entries.map((e) => e.toLowerCase()) : entries);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return new Set();
      }
      throw error;
    }
  }
}
