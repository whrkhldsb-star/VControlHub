import fs, { type FileHandle } from "node:fs/promises";
import {
  expandStorageBasePath,
  openManagedLocalFile,
  pinLocalArchiveDirectory,
  resolveLocalAbsolutePath,
} from "@/lib/storage";
import { isStorageStagingPath } from "@/lib/storage/staging-paths";
import path from "node:path";
import {
  type SearchNode,
  logger,
  type ContentSearchResult,
  MAX_RESULTS,
  MAX_DEPTH,
  LOCAL_SEARCH_TIME_BUDGET_MS,
  LOCAL_SEARCH_FILE_BUDGET,
  type NodeSearchOutcome,
  MAX_SNIPPETS_PER_FILE,
  maxFileSizeBytes,
  isSearchableFile,
  truncateSnippet,
} from "./content-search-rules";

/**
 * Search LOCAL storage node by recursively reading files.
 */
export async function searchLocalNode(
  target: SearchNode,
  query: string,
  searchPath: string,
  /** Paths among these that are in the recycle bin. */
  deletedAmong: (relativePaths: string[]) => Promise<Set<string>> = async () => new Set(),
): Promise<NodeSearchOutcome> {
  const { id: nodeId, name: nodeName, basePath } = target;
  const results: ContentSearchResult[] = [];
  // Set when the walk stopped early (result cap, depth cap): the caller
  // must say the results are incomplete instead of presenting them as all.
  let truncated = false;
  const lowerQuery = query.toLowerCase();
  const nodeRoot = path.resolve(expandStorageBasePath(basePath));
  const searchDiskRoot = process.platform === "win32" ? await fs.realpath(nodeRoot) : nodeRoot;
  // No path means the whole node. resolveLocalAbsolutePath rejects the empty
  // path (it resolves file targets), which made every default search of a
  // LOCAL node fail and return nothing. A sub-path keeps its containment
  // check, including the symlink-aware one.
  const searchRoot = searchPath ? resolveLocalAbsolutePath(basePath, searchPath) : nodeRoot;

  logger.debug("Local content search", { nodeId, searchRoot, query });

  // Recycle-bin files keep their bytes on disk, so the walk finds them;
  // they are dropped before they count against the result cap. Filtered
  // only afterwards, 100 deleted matches used up the cap and every live
  // match was missed.
  let checked = 0;
  async function dropDeletedMatches() {
    const fresh = results.slice(checked);
    const deleted = await deletedAmong(fresh.map((result) => result.relativePath));
    if (deleted.size > 0) {
      const kept = fresh.filter((result) => !deleted.has(result.relativePath));
      results.splice(checked, fresh.length, ...kept);
    }
    checked = results.length;
  }
  const full = async () => {
    if (results.length <= MAX_RESULTS) return false;
    await dropDeletedMatches();
    return results.length > MAX_RESULTS;
  };

  // A query with no hit used to read the whole tree on every keystroke:
  // stop after a time or file budget and say the result is partial.
  const startedAt = Date.now();
  let filesRead = 0;
  const overBudget = () => {
    if (Date.now() - startedAt > LOCAL_SEARCH_TIME_BUDGET_MS || filesRead >= LOCAL_SEARCH_FILE_BUDGET) {
      truncated = true;
      return true;
    }
    return false;
  };
  async function walk(dir: string, depth: number): Promise<void> {
    if (await full() || overBudget()) return;
    if (depth > MAX_DEPTH) {
      truncated = true;
      return;
    }

    // Windows has no O_NOFOLLOW. Pin this directory chain once, then identify each
    // opened leaf against a non-following lookup in the pinned parent.
    if (process.platform !== "win32") return scanDirectory(dir, depth);
    const pinned = await pinLocalArchiveDirectory(basePath, path.relative(nodeRoot, dir).split(path.sep).join("/"))
      .catch(() => null);
    if (!pinned?.cwd) { truncated = true; return; }
    try { await scanDirectory(pinned.cwd, depth, pinned.openChild); } finally { await pinned.close(); }
  }
  async function scanDirectory(dir: string, depth: number, openChild?: (name: string) => Promise<FileHandle>) {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      truncated = true;
      return;
    }

    for (const entry of entries) {
      // One match past the cap tells that there were more.
      if (await full() || overBudget()) return;

      const fullPath = path.join(dir, entry.name);
      const relativePath = path.relative(searchDiskRoot, fullPath).split(path.sep).join("/");
      if (isStorageStagingPath(process.platform === "win32" ? relativePath.toLowerCase() : relativePath)) continue;

      if (entry.isDirectory()) {
        // Skip hidden directories and common non-searchable dirs
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        await walk(path.join(nodeRoot, relativePath), depth + 1);
      } else if (entry.isFile() && isSearchableFile(entry.name)) {
        try {
          filesRead += 1;
          const handle = openChild ? await openChild(entry.name) : await openManagedLocalFile(basePath, relativePath);
          let content: string;
          try {
            const stat = await handle.stat({ bigint: true });
            if (!stat.isFile() || stat.size > maxFileSizeBytes()) continue;
            const bytes = Buffer.alloc(Number(stat.size));
            let used = 0;
            while (used < bytes.length) {
              const { bytesRead } = await handle.read(bytes, used, bytes.length - used, used);
              if (!bytesRead) break;
              used += bytesRead;
            }
            content = bytes.toString("utf8", 0, used);
          } finally { await handle.close(); }
          const lines = content.split(/\r\n?|\n/);
          const snippets: string[] = [];
          const lineNumbers: number[] = [];

          for (let i = 0; i < lines.length && snippets.length < MAX_SNIPPETS_PER_FILE; i++) {
            const line = lines[i];
            if (line && line.toLowerCase().includes(lowerQuery)) {
              snippets.push(truncateSnippet(line));
              lineNumbers.push(i + 1);
            }
          }

          if (snippets.length > 0) {
            results.push({
              filePath: fullPath,
              relativePath,
              nodeId, nodeName, nodeDriver: target.driver,
              snippets, lineNumbers,
            });
          }
        } catch {
          truncated = true;
        }
      }
    }
  }

  await walk(searchRoot, 0);
  await dropDeletedMatches();
  return { results: results.slice(0, MAX_RESULTS), truncated: truncated || results.length > MAX_RESULTS };
}
