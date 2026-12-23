import { fileShareDrivers, findStorageDriverCapabilities } from "@/lib/storage/drivers/capabilities";
import { countLostFileWrites } from "@/lib/storage/agent-file-queue";
import { countServerDownloadDependencies } from "@/lib/downloads/relay-cleanup";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { AGENT_JOB_STILL_ACTIVE } from "./agent/job-receipts";

export type ServerDeletionImpact = {
  storageNodes: number;
  files: number;
  fileVersions: number;
  shares: number;
  mediaItems: number;
  scheduledTasks: number;
  alertRules: number;
  playbooks: number;
  syncJobs: number;
  quickServices: number;
  backupSchedules: number;
  backupRecords: number;
  /**
   * Work still running against the server. Its rows go with the server by
   * cascade: a running command lost its targets (the remote process went on
   * with nowhere to report) and a running download its task (aria2 kept
   * fetching). Moving the server is refused for the same reason.
   */
  unfinishedCommands: number;
  unfinishedAgentJobs: number;
  unfinishedDownloads: number;
  pendingFileWrites: number;
};

function jsonReferencesServer(value: unknown, serverId: string): boolean {
  if (Array.isArray(value)) return value.some((item) => jsonReferencesServer(item, serverId));
  if (!value || typeof value !== "object") return false;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (key === "serverId" && nested === serverId) return true;
    if (key === "serverIds" && Array.isArray(nested) && nested.includes(serverId)) return true;
    if (jsonReferencesServer(nested, serverId)) return true;
  }
  return false;
}

export function listServerStorageNodes(serverId: string, db: Prisma.TransactionClient = prisma) {
  return db.storageNode.findMany({
    where: { OR: [{ serverId }, { driver: { in: fileShareDrivers }, agentFileShare: { is: { serverId } } }] },
    select: { id: true, name: true, driver: true, teamId: true, directAccessMode: true, publicBaseUrl: true },
  });
}

/**
 * The storage nodes that go through a server and what deleting it does to each (deleteServerProfile): a node the
 * Hub reaches over the server's SSH is deleted with it, its files left on the server's disk; an Agent's drive is
 * kept, empty of a pairing, to be paired again.
 */
export async function describeServerStorageFates(serverId: string, db: Prisma.TransactionClient = prisma) {
  return (await listServerStorageNodes(serverId, db)).map((node) => ({
    name: node.name,
    fate: findStorageDriverCapabilities(node.driver)?.serverBinding === "file-share" ? "kept" as const : "deleted" as const,
  }));
}

export async function getServerDeletionImpact(serverId: string, db: Prisma.TransactionClient = prisma,
  bindings?: Awaited<ReturnType<typeof listServerStorageNodes>>): Promise<ServerDeletionImpact> {
  const storageNodes = bindings ?? await listServerStorageNodes(serverId, db);
  const storageNodeIds = storageNodes.map((node) => node.id);
  const storageScope = storageNodeIds.length > 0 ? { storageNodeId: { in: storageNodeIds } } : null;

  const [
    files,
    fileVersions,
    shares,
    mediaItems,
    scheduledTasks,
    alertRules,
    playbooks,
    syncJobs,
    quickServices,
    backupSchedules,
    backupRecords,
    unfinishedCommands,
    unfinishedAgentJobs,
    unfinishedDownloads,
    pendingFileWrites,
  ] = await Promise.all([
    storageScope ? db.fileEntry.count({ where: storageScope }) : 0,
    storageScope ? db.fileVersion.count({ where: storageScope }) : 0,
    storageScope ? db.shareLink.count({ where: storageScope }) : 0,
    storageScope ? db.mediaItem.count({ where: storageScope }) : 0,
    db.scheduledTask.count({ where: { serverIds: { has: serverId } } }),
    db.alertRule.count({ where: { serverIds: { has: serverId } } }),
    // Pre-filter in SQL: loading every playbook's step JSON into memory to
    // look for one id scanned the whole table per confirmation dialog.
    // The exact JSON check below still decides.
    db.$queryRaw<Array<{ steps: unknown }>>`SELECT steps FROM playbooks WHERE steps::text LIKE ${`%${serverId.replace(/[\\%_]/g, "\\$&")}%`}`,
    db.syncJob.count({
      where: { OR: [{ sourceServerId: serverId }, { targetServerId: serverId }] },
    }),
    db.quickService.count({ where: { serverId } }),
    db.vpsBackupSchedule.count({ where: { serverId } }),
    db.vpsBackupRecord.count({ where: { serverId } }),
    db.commandTarget.count({ where: { serverId, status: { in: ["PENDING_APPROVAL", "APPROVED", "RUNNING", "CANCELLING"] } } }),
    // CLAIMED includes running commands. A cancellation request has no completedAt until the Agent acknowledges it.
    // A pending job past its claim window, or work claimed under a retired credential, can never change again.
    db.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS count FROM server_agent_jobs j JOIN servers s ON s.id = j."serverId"
      WHERE j."serverId" = ${serverId} AND ${AGENT_JOB_STILL_ACTIVE}`.then(([row]) => row?.count ?? 0),
    countServerDownloadDependencies(serverId, db),
    countLostFileWrites(db, serverId),
  ]);

  return {
    storageNodes: storageNodes.length,
    files,
    fileVersions,
    shares,
    mediaItems,
    scheduledTasks,
    alertRules,
    playbooks: playbooks.filter((playbook) => jsonReferencesServer(playbook.steps, serverId)).length,
    syncJobs,
    quickServices,
    backupSchedules,
    backupRecords,
    unfinishedCommands,
    unfinishedAgentJobs,
    unfinishedDownloads,
    pendingFileWrites,
  };
}

type BlockingImpact = Exclude<keyof ServerDeletionImpact, "storageNodes">;

export function getBlockingServerDeletionImpact(impact: ServerDeletionImpact) {
  return Object.entries(impact).filter(
    ([key, count]) => key !== "storageNodes" && count > 0,
  ) as Array<[BlockingImpact, number]>;
}

/** The words for each count that blocks a deletion. Typed by the count, so that a new one cannot go without. */
const BLOCKER_COPY: Record<BlockingImpact, string> = {
  files: "backend.server.deletionBlocker.files",
  fileVersions: "backend.server.deletionBlocker.fileVersions",
  shares: "backend.server.deletionBlocker.shares",
  mediaItems: "backend.server.deletionBlocker.mediaItems",
  scheduledTasks: "backend.server.deletionBlocker.scheduledTasks",
  alertRules: "backend.server.deletionBlocker.alertRules",
  playbooks: "backend.server.deletionBlocker.playbooks",
  syncJobs: "backend.server.deletionBlocker.syncJobs",
  quickServices: "backend.server.deletionBlocker.quickServices",
  backupSchedules: "backend.server.deletionBlocker.backupSchedules",
  backupRecords: "backend.server.deletionBlocker.backupRecords",
  unfinishedCommands: "backend.server.deletionBlocker.unfinishedCommands",
  unfinishedAgentJobs: "backend.server.deletionBlocker.unfinishedAgentJobs",
  unfinishedDownloads: "backend.server.deletionBlocker.unfinishedDownloads",
  pendingFileWrites: "backend.server.deletionBlocker.pendingFileWrites",
};

/**
 * What still refers to the server, for the sentence that refuses to delete it. The refusal listed the fields of
 * the count as they are named here ("files=120, fileVersions=3, unfinishedCommands=2").
 */
export function describeServerDeletionBlockers(
  blockers: ReadonlyArray<readonly [BlockingImpact, number]>,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  return blockers.map(([name, count]) => t(BLOCKER_COPY[name], { count })).join(t("backend.server.deletionBlocker.separator"));
}

export function countActiveFileProxies(serverId: string, tx: Prisma.TransactionClient) {
  // Only a confirmed stop records "stopped"; any other state may still have a process.
  return tx.serverFileProxy.count({ where: { serverId, status: { not: "stopped" } } });
}
