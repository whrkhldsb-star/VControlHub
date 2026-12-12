import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { apiCopy } from "@/lib/i18n/api-copy";
import { createLogger } from "@/lib/logging";
import { readDirectoryIndex } from "./directory-index";
import { storageDirectoryListing } from "./drivers/capabilities";
import { getLocalSyncNode, syncLocalDirectoryEntries } from "./local-sync";
import { isCaseInsensitiveStorageNode, normalizeStorageTargetDirectory } from "./path-utils";
import { readableStoragePath, type ReadableStorageScope } from "./readable-scope";
import { getSftpSyncNode, syncSftpDirectoryEntries } from "./sftp-sync";
import { isStorageStagingPath } from "./staging-paths";
import { getWebDavSyncNode, syncWebDavDirectoryEntries } from "./webdav-sync";

/**
 * Index a folder and the folders below it.
 *
 * The file index is filled one folder at a time, when somebody opens that folder in the file manager.
 * Everything that reads the index instead of the storage — the media scan, the search across all files, a
 * shared folder's file list — therefore only knew the folders that had been opened before: a photo two
 * levels down in a folder nobody had clicked was not in the media library and not in the search.
 *
 * This walks the tree breadth first with the same one-folder syncs the file manager uses (LOCAL, SFTP,
 * WebDAV and Agent nodes alike), so the index keeps a single writer per driver. It is bounded — by folders,
 * by depth and by time — because a storage node can be arbitrarily large and this runs inside a request:
 * when a bound is reached the result says so (`partial`), and the caller tells the user the index may be
 * incomplete instead of presenting it as everything there is. Shallow folders come first, so what a bound
 * cuts off is the deepest part.
 */

export type RecursiveIndexLimits = {
  /** Folders listed at most, over the whole call. */
  maxDirectories: number;
  /** Levels below the starting folder; the starting folder is level 0. */
  maxDepth: number;
  /** Wall-clock budget. Checked between folders: one slow listing can run past it. */
  maxDurationMs: number;
};

export const RECURSIVE_INDEX_DEFAULT_LIMITS: RecursiveIndexLimits = {
  maxDirectories: 2_000,
  maxDepth: 16,
  maxDurationMs: 60_000,
};

/** Why an index run stopped before the whole tree was listed. */
export type RecursiveIndexStopReason = "directoryLimit" | "depthLimit" | "timeLimit" | "errors";

export type RecursiveIndexResult = {
  /** Folders listed. */
  directories: number;
  created: number;
  updated: number;
  deleted: number;
  /** Folders that could not be listed (first few messages; `errorCount` is the total). */
  errors: string[];
  errorCount: number;
  /** True when part of the tree was not listed: a limit was reached, or a folder failed. */
  partial: boolean;
  reasons: RecursiveIndexStopReason[];
};

const MAX_REPORTED_ERRORS = 10;
const logger = createLogger("storage-index");

type IndexSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
type IndexNode = { id: string; driver: string };

export function emptyRecursiveIndexResult(): RecursiveIndexResult {
  return { directories: 0, created: 0, updated: 0, deleted: 0, errors: [], errorCount: 0, partial: false, reasons: [] };
}

/** Fold `next` into `into` (several nodes indexed in one run). */
export function mergeRecursiveIndexResults(into: RecursiveIndexResult, next: RecursiveIndexResult): RecursiveIndexResult {
  into.directories += next.directories;
  into.created += next.created;
  into.updated += next.updated;
  into.deleted += next.deleted;
  into.errorCount += next.errorCount;
  for (const error of next.errors) if (into.errors.length < MAX_REPORTED_ERRORS) into.errors.push(error);
  into.partial = into.partial || next.partial;
  for (const reason of next.reasons) if (!into.reasons.includes(reason)) into.reasons.push(reason);
  return into;
}

type DirectorySync = (relativePath: string) => Promise<{ created: number; updated: number; deleted: number; errors: string[] }>;

/** The one-folder sync of the node's driver, or null when the node cannot be indexed (or is not visible to the session). */
export async function directorySyncFor(node: IndexNode, session?: IndexSession | null): Promise<{ sync: DirectorySync; caseInsensitive: boolean } | null> {
  const listing = storageDirectoryListing(node.driver);
  if (listing === "filesystem") {
    const syncNode = await getLocalSyncNode(node.id, session);
    if (!syncNode) return null;
    return {
      caseInsensitive: isCaseInsensitiveStorageNode(syncNode),
      sync: (relativePath) => syncLocalDirectoryEntries({ node: syncNode, relativePath }),
    };
  }
  if (listing === "sftp") {
    const syncNode = await getSftpSyncNode(node.id, session);
    if (!syncNode) return null;
    return {
      caseInsensitive: isCaseInsensitiveStorageNode(syncNode),
      // One level per call: the walk below owns the recursion and its bounds for every driver.
      sync: (relativePath) => syncSftpDirectoryEntries({ node: syncNode, remotePath: relativePath, recursive: false, maxDepth: 1 }),
    };
  }
  if (listing === "remote-client") {
    const syncNode = session
      ? await getWebDavSyncNode(node.id, session)
      : await prisma.storageNode.findFirst({ where: { id: node.id }, select: { id: true, driver: true, basePath: true, webdavConfigEncrypted: true } });
    if (!syncNode) return null;
    return {
      caseInsensitive: isCaseInsensitiveStorageNode(syncNode),
      sync: (relativePath) => syncWebDavDirectoryEntries({ node: syncNode, relativePath }),
    };
  }
  return null;
}

/**
 * Index `relativePath` on `node` and the folders below it, within `limits`.
 *
 * `budget` lets one request share its limits over several nodes: pass the same object to each call and it
 * is counted down (folders) and its deadline kept. `readable` skips what the session may not read on a node
 * narrowed by access grants.
 */
export async function indexStorageTree(input: {
  node: IndexNode;
  relativePath?: string;
  session?: IndexSession | null;
  readable?: ReadableStorageScope | null;
  limits?: Partial<RecursiveIndexLimits>;
  budget?: RecursiveIndexBudget;
  signal?: AbortSignal;
}): Promise<RecursiveIndexResult> {
  const result = emptyRecursiveIndexResult();
  const budget = input.budget ?? createRecursiveIndexBudget(input.limits);
  const stop = (reason: RecursiveIndexStopReason) => {
    result.partial = true;
    if (!result.reasons.includes(reason)) result.reasons.push(reason);
  };
  const fail = (error: unknown) => {
    result.errorCount += 1;
    if (result.errors.length < MAX_REPORTED_ERRORS) {
      logger.warn("Directory indexing failed", { nodeId: input.node.id, error: error instanceof Error ? error.message : String(error) });
      result.errors.push(apiCopy("apiCopy.failed.to.read.storage.node.c8b339ff"));
    }
    stop("errors");
  };

  const start = normalizeStorageTargetDirectory(input.relativePath);
  if (!start.ok) {
    fail(start.reason);
    return result;
  }
  let driver: Awaited<ReturnType<typeof directorySyncFor>>;
  try {
    driver = await directorySyncFor(input.node, input.session);
  } catch (error) {
    fail(error);
    return result;
  }
  if (!driver) return result;

  const keyOf = (value: string) => (driver.caseInsensitive ? value.toLowerCase() : value);
  const scope = input.readable ?? null;
  // On a node narrowed by access grants only the granted folders are listed. When the starting folder is
  // above them, the walk starts at the grants inside it: the folders in between are not the session's to list.
  const roots = readableStoragePath(scope, input.node.id, start.path)
    ? [start.path]
    : (scope?.grantRules ?? [])
        .filter((rule) => rule.storageNodeId === input.node.id && (!start.path || keyOf(rule.pathPrefix).startsWith(`${keyOf(start.path)}/`)))
        .map((rule) => rule.pathPrefix);
  const queue: Array<{ path: string; depth: number }> = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (seen.has(keyOf(root))) continue;
    seen.add(keyOf(root));
    queue.push({ path: root, depth: 0 });
  }
  while (queue.length > 0) {
    if (input.signal?.aborted) {
      stop("timeLimit");
      break;
    }
    if (budget.directoriesLeft <= 0) {
      stop("directoryLimit");
      break;
    }
    if (Date.now() >= budget.deadline) {
      stop("timeLimit");
      break;
    }
    const { path, depth } = queue.shift()!;
    budget.directoriesLeft -= 1;
    result.directories += 1;
    try {
      const synced = await driver.sync(path);
      result.created += synced.created;
      result.updated += synced.updated;
      result.deleted += synced.deleted;
      if (synced.errors.length > 0) {
        // The folder was not listed (or only in part): what the index holds below it is not known to be current.
        for (const message of synced.errors) fail(message);
        continue;
      }
    } catch (error) {
      fail(error);
      continue;
    }

    const children: string[] = [];
    try {
      for await (const page of readDirectoryIndex(input.node.id, path, prisma, driver.caseInsensitive)) {
        for (const entry of page) {
          if (entry.isDeleted || entry.entryType !== "DIRECTORY" || isStorageStagingPath(entry.relativePath)) continue;
          children.push(entry.relativePath);
        }
      }
    } catch (error) {
      fail(error);
      continue;
    }
    if (children.length === 0) continue;
    if (depth >= budget.maxDepth) {
      stop("depthLimit");
      continue;
    }
    for (const child of children) {
      if (seen.has(keyOf(child))) continue;
      seen.add(keyOf(child));
      queue.push({ path: child, depth: depth + 1 });
    }
  }
  return result;
}

export type RecursiveIndexBudget = { directoriesLeft: number; deadline: number; maxDepth: number };

export function createRecursiveIndexBudget(limits?: Partial<RecursiveIndexLimits>, now = Date.now()): RecursiveIndexBudget {
  const merged = { ...RECURSIVE_INDEX_DEFAULT_LIMITS, ...limits };
  return {
    directoriesLeft: Math.max(0, Math.floor(merged.maxDirectories)),
    deadline: now + Math.max(0, merged.maxDurationMs),
    maxDepth: Math.max(0, Math.floor(merged.maxDepth)),
  };
}

/**
 * Index several nodes from their roots under one shared budget, so a request over a whole library stays
 * bounded however many nodes it has. Nodes are taken in the order given; when the budget runs out the
 * remaining ones are not started and the result is partial.
 */
export async function indexStorageNodes(input: {
  nodes: IndexNode[];
  /** Keyset pages in ascending id order. The first page is supplied by the caller. */
  nextNodes?: (after: string) => Promise<IndexNode[]>;
  session?: IndexSession | null;
  readable?: ReadableStorageScope | null;
  limits?: Partial<RecursiveIndexLimits>;
  signal?: AbortSignal;
}): Promise<RecursiveIndexResult & { nodes: number }> {
  const budget = createRecursiveIndexBudget(input.limits);
  const total = emptyRecursiveIndexResult();
  let nodes = 0;
  let page = input.nodes;
  for (;;) {
    for (const node of page) {
      if (!readableStoragePath(input.readable ?? null, node.id, "", true)) continue;
      if (input.signal?.aborted || budget.directoriesLeft <= 0 || Date.now() >= budget.deadline) {
        total.partial = true;
        const reason: RecursiveIndexStopReason = budget.directoriesLeft <= 0 ? "directoryLimit" : "timeLimit";
        if (!total.reasons.includes(reason)) total.reasons.push(reason);
        return { ...total, nodes };
      }
      nodes += 1;
      mergeRecursiveIndexResults(total, await indexStorageTree({ node, session: input.session, readable: input.readable, budget, signal: input.signal }));
    }
    if (page.length < 500 || !input.nextNodes) break;
    page = await input.nextNodes(page[page.length - 1]!.id);
  }
  return { ...total, nodes };
}
