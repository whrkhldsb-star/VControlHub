import { assertNotRecycled } from "./archive-access";
import { lockStorageFileOverwrite } from "./file-overwrite-lock";
import type { SessionPayload } from "@/lib/auth/session";
import { activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { guessMimeType } from "@/lib/storage/mime-inference";
import { BusinessError } from "@/lib/errors";
import { createLogger } from "@/lib/logging";
import { t } from "@/lib/i18n/service-translations";
import { createRemoteStorageClient } from "./agent-file-client";
import { findStorageDriverCapabilities, storageDirectoryListing } from "./drivers/capabilities";
import type { WebDavStorageNode } from "./webdav-credentials";
import { normalizeStorageTargetDirectory } from "./path-utils";
import { isStorageStagingPath } from "./staging-paths";
import { readDirectoryIndex } from "./directory-index";
import { indexRowChange, keptIndexOfEmptyRoot, removeMissingIndexRows } from "./sync-reconcile";

const logger = createLogger("storage.webdav-sync");
const WRITE_BATCH_SIZE = 500;
const inventorySelect = {
  id: true, relativePath: true, isDeleted: true, updatedAt: true,
  name: true, entryType: true, mimeType: true, size: true, storageVersion: true, checksumSha256: true,
} as const;
type IndexedEntry = {
  id: string; relativePath: string; isDeleted: boolean; updatedAt: Date;
  name: string; entryType: string; mimeType: string | null; size: bigint | null; storageVersion: string | null; checksumSha256: string | null;
};

export async function getWebDavSyncNode(nodeId: string, session: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">) {
  return prisma.storageNode.findFirst({
    where: { id: nodeId, ...activeCustomerTeamWhere(session) },
    select: { id: true, driver: true, basePath: true, webdavConfigEncrypted: true },
  });
}

/** Depth-one inventory only. Never prune on an incomplete/failed remote response. */
export async function syncWebDavDirectoryEntries(input: { node: WebDavStorageNode & { id: string; driver: string; expectedRoot?: string }; relativePath?: string }) {
  const result = { synced: 0, created: 0, updated: 0, deleted: 0, errors: [] as string[] };
  if (storageDirectoryListing(input.node.driver) !== "remote-client") throw new Error("Storage node is not a WebDAV node");
  const dir = normalizeStorageTargetDirectory(input.relativePath);
  if (!dir.ok) { result.errors.push(dir.reason); return result; }
  let phase: "list" | "index" = "list";
  let release: (() => Promise<void>) | undefined;
  try {
    // Finish the remote read before opening a database transaction.
    release = await lockStorageFileOverwrite(input.node.id, dir.path);
    const listingStartedAt = new Date();
    const listing = await createRemoteStorageClient(input.node).list(dir.path);
    const entries = [...new Map(listing.filter(entry => !isStorageStagingPath(entry.relativePath))
      .map(entry => [entry.relativePath, entry])).values()];
    const paths = new Set(entries.map((entry) => entry.relativePath));
    phase = "index";
    if (dir.path) await assertNotRecycled(input.node.id, dir.path);
    const committed = await prisma.$transaction(async (tx) => {
      const counts = { synced: 0, created: 0, updated: 0, deleted: 0 };
      const indexed = new Map<string, IndexedEntry>();
      // Include tombstones in the batch lookup. Read every page before pruning.
      for await (const page of readDirectoryIndex(input.node.id, dir.path, tx)) {
        for (const entry of page) indexed.set(entry.relativePath, entry);
      }
      const dataFor = (entry: (typeof entries)[number]) => ({
        name: entry.name, entryType: entry.isDirectory ? "DIRECTORY" as const : "FILE" as const,
        mimeType: entry.isDirectory ? "inode/directory" : guessMimeType(entry.name),
        size: entry.isDirectory || entry.size === null ? null : BigInt(entry.size),
        storageVersion: entry.isDirectory ? null : entry.etag ?? (entry.lastModifiedMs ? String(entry.lastModifiedMs) : null),
      });
      const syncExisting = async (existing: IndexedEntry, entry: (typeof entries)[number]) => {
        if (existing.isDeleted) return;
        // The listed version is kept even without a checksum: deletes of the file Agent are pinned to it.
        const change = indexRowChange(existing, dataFor(entry), true);
        if (!change) {
          counts.synced += 1;
          return;
        }
        // Predicate guards against recycle-bin races; never write isDeleted=false here.
        const updated = await tx.fileEntry.updateMany({ where: { id: existing.id, isDeleted: false, updatedAt: { equals: existing.updatedAt, lt: listingStartedAt } }, data: change });
        counts.updated += updated.count;
        counts.synced += updated.count;
      };
      for (const entry of entries) {
        const existing = indexed.get(entry.relativePath);
        if (existing) await syncExisting(existing, entry);
      }
      const missing = entries.filter((entry) => !indexed.has(entry.relativePath));
      for (let offset = 0; offset < missing.length; offset += WRITE_BATCH_SIZE) {
        const batch = missing.slice(offset, offset + WRITE_BATCH_SIZE);
        // Avoid catching a unique violation inside a PostgreSQL transaction (it aborts it).
        const created = await tx.fileEntry.createMany({
          data: batch.map((entry) => ({ storageNodeId: input.node.id, relativePath: entry.relativePath, ...dataFor(entry), isDeleted: false })),
          skipDuplicates: true,
        });
        counts.created += created.count;
        // The transaction owns these inserts; no conflict read or second write is needed.
        if (created.count === batch.length) {
          counts.synced += created.count;
          continue;
        }
        const resolved = await tx.fileEntry.findMany({
          where: { storageNodeId: input.node.id, relativePath: { in: batch.map((entry) => entry.relativePath) } },
          select: inventorySelect,
        });
        const byPath = new Map(resolved.map((entry) => [entry.relativePath, entry]));
        for (const entry of batch) {
          const existing = byPath.get(entry.relativePath);
          if (!existing) throw new Error("WebDAV index conflict unresolved");
          // Fresh inserts compare equal; only changed, live conflict winners need a write.
          await syncExisting(existing, entry);
        }
      }
      const stale = [...indexed.values()].filter((entry) => !entry.isDeleted && entry.updatedAt < listingStartedAt && !paths.has(entry.relativePath));
      const kept = keptIndexOfEmptyRoot({ storageNodeId: input.node.id, driver: input.node.driver, directory: dir.path, listed: paths.size, liveIndexed: stale.length });
      if (kept) return { counts, kept };
      const { deleted } = await removeMissingIndexRows({ storageNodeId: input.node.id, stale, listedAt: listingStartedAt, db: tx });
      return { counts: { ...counts, deleted }, kept };
    }, { isolationLevel: "Serializable", timeout: 60_000 });
    // Only report counters after commit; any page/write/prune failure rolls back.
    Object.assign(result, committed.counts);
    if (committed.kept) result.errors.push(committed.kept);
  } catch (error) {
    // Allowlisted context only: no exception, upstream body, URL, path or credentials.
    const agent = findStorageDriverCapabilities(input.node.driver)?.serverBinding === "file-share";
    logger.warn(agent ? "Agent directory sync failed" : "WebDAV directory sync failed", { storageNodeId: input.node.id, phase });
    // A folder too large to list says so; other failures of the listing are the connection's.
    result.errors.push(phase === "index" ? t("backend.storage.indexUpdateFailed") : error instanceof BusinessError ? error.message
      : agent ? t("backend.fileAgent.unavailable") : t("backend.storage.webdavReadFailed"));
  } finally { await release?.(); }
  return result;
}
