import { prisma } from "@/lib/db";
import { apiCopy } from "@/lib/i18n/api-copy";
import { logError } from "@/lib/logging";
import { shellQuote } from "@/lib/shell-quote";
import { buildSshParamsFromServer, execRemoteCommand } from "@/lib/ssh/client";
import { buildOneTimeKeyRevokeCommand } from "./one-time-key";
import { assertSyncRemoteSucceeded } from "./remote-result";
import { encodeSyncRun, readSyncRun } from "./run-receipt";
import { legFileStem } from "./runtime-access";
import { endpointIdentity } from "./runtime-preflight";
import { getSyncTempKeyPath, retireSyncReceiverLease, syncReceiverLeasePath } from "./service-commands";
import { getSyncJobForExecution } from "./service-crud";

export const CLEANUP_PREFIX = "cleanup:";

/** RUNNING without completion after this age is treated as abandoned (OOM/kill). */
export const STALE_SYNC_RUNNING_MS = 30 * 60 * 1000;

/**
 * Reclaim SyncJob rows stuck in RUNNING after process death.
 * executeSyncJob only CAS-claims IDLE/ERROR→RUNNING; without reclaim, isSyncJobDue
 * and the schedule worker skip forever and manual /run also fails CAS.
 */
export async function reclaimStaleRunningSyncJobs(options?: {
  olderThanMs?: number;
  now?: Date;
}): Promise<string[]> {
  const olderThanMs = options?.olderThanMs ?? STALE_SYNC_RUNNING_MS;
  const now = options?.now ?? new Date();
  const cutoff = new Date(now.getTime() - olderThanMs);

  const stale = await prisma.syncJob.findMany({
    where: { status: "RUNNING", updatedAt: { lt: cutoff } },
    select: { id: true, activeRunId: true },
    take: 16,
    orderBy: { updatedAt: "asc" },
  });

  const reclaimed: string[] = [];
  async function reclaim(job: (typeof stale)[number]) {
    const retry = job.activeRunId?.startsWith(CLEANUP_PREFIX);
    // compat(remove by 2027-06-30): a sync that a release before 2026-11-21 left RUNNING may hold no run id: the job
    // id names its temporary files then, and its log is the job's RUNNING one (see the release below).
    const leaseId = retry ? job.activeRunId!.slice(CLEANUP_PREFIX.length) : (job.activeRunId ?? job.id);
    const marker = CLEANUP_PREFIX + leaseId;
    const moved = await prisma.$transaction(async (tx) => {
      // Replace the dead owner's fence before touching either remote. Keep its run id and
      // keep the destination busy until both hosts have confirmed removal.
      const claimed = await tx.syncJob.updateMany({
        where: { id: job.id, activeRunId: job.activeRunId, status: "RUNNING", updatedAt: { lt: cutoff } },
        data: { activeRunId: marker, updatedAt: now, cancelRequestedAt: null,
          lastSyncResult: "Failed: worker lost; temporary SSH credential cleanup pending" },
      });
      if (!claimed.count) return false;
      return true;
    });
    if (!moved) return;
    try {
      const receipt = await sweepOneTimeSyncAccess(job.id, leaseId);
      const released = await prisma.$transaction(async tx => {
        const summary = "Failed: interrupted sync; temporary SSH credential cleanup completed";
        const result = await tx.syncJob.updateMany({
          where: { id: job.id, status: "RUNNING", activeRunId: marker },
          data: { status: "ERROR", activeRunId: null, cancelRequestedAt: null, lastSyncResult: summary },
        });
        if (result.count) await tx.syncLog.updateMany({
          where: { syncJobId: job.id, ...(job.activeRunId && leaseId !== job.id ? { id: leaseId } : { status: "RUNNING" }) },
          data: { status: "FAILED", completedAt: now, errorMessage: receipt ? encodeSyncRun({ scope: receipt.scope, result: summary,
            error: receipt.error ?? apiCopy("apiCopy.reclaimed.stale.running.sync.after.process.loss.8aa169ca") }) : null },
        });
        return result;
      });
      if (released.count) reclaimed.push(job.id);
    } catch (error) {
      logError(`[Sync] Cleanup for job ${job.id}, run ${leaseId} will be retried:`, error);
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, stale.length) }, async () => {
    let job;
    while ((job = stale.shift())) {
      try { await reclaim(job); } catch (error) { logError(`[Sync] Could not claim stale job ${job.id}:`, error); }
    }
  }));
  return reclaimed;
}

/**
 * A run that died (worker killed, hub restarted) never reached its finally:
 * a one-time key line can still be in authorized_keys on either server (the
 * reverse leg installs on the job's source), and the private key, SSHPASS env
 * file (credential mode) and known_hosts files in the other server's /tmp.
 * Remove them on both servers, best effort: a one-time key line also stops
 * working at its expiry time, and the next install on that host removes it too.
 */
async function sweepOneTimeSyncAccess(jobId: string, leaseId: string) {
  const job = await getSyncJobForExecution(jobId);
  if (!job) throw new Error("Sync job unavailable for credential cleanup");
  // compat(remove by 2027-06-30): leases of releases before 2026-11-22 are swept on the job's current endpoints: a
  // plain run id (before 2026-11-21) carries no endpoint identity, and an identity written before run receipts hashes
  // fewer fields (`endpointIdentity(job, true)`). Only this cleanup can remove their temporary keys and password
  // files: it runs over SSH on both servers, which a migration cannot do.
  const [runId, identity] = leaseId.split("~");
  if (!runId) throw new Error("Missing sync run identity");
  const receipt = readSyncRun((await prisma.syncLog.findUnique({ where: { id: leaseId }, select: { errorMessage: true } }))?.errorMessage, true);
  const changed = Boolean(identity && identity !== endpointIdentity(job, !receipt));
  if (changed && !receipt?.cleanup) throw new Error("Original sync endpoint unavailable for cleanup");
  const endpoints = changed && receipt?.cleanup ? receipt.cleanup : [job.sourceServer, job.targetServer];
  const servers = endpoints.filter((server, index) => endpoints.findIndex(other => other.id === server.id) === index);
  const files = (["fwd", "rev"] as const).flatMap((leg) => (["rsync", "tar", "env", "known_hosts"] as const).map((purpose) => getSyncTempKeyPath(legFileStem(runId, leg), purpose)));
  const retire = (["fwd", "rev"] as const)
    .map(leg => retireSyncReceiverLease(syncReceiverLeasePath(legFileStem(runId, leg)))).join("\n");
  const results = await Promise.allSettled(servers.map(async server => {
    const live = server.id === job.sourceServer.id ? job.sourceServer : job.targetServer;
    const sameEndpoint = !changed || (server.teamId === live.teamId && server.host === live.host && server.port === live.port
      && server.username === live.username && server.hostKeySha256 === live.hostKeySha256 && server.managementMode === live.managementMode
      && server.operatingSystem === live.operatingSystem && (server.managementMode !== "AGENT" || server.agentTokenHash === live.agentTokenHash));
    const sameAgent = server.managementMode === "AGENT" && !server.sshKey?.privateKey && !server.password && !!server.agentTokenHash
      && live.managementMode === "AGENT" && server.teamId === live.teamId && server.agentTokenHash === live.agentTokenHash;
    if (!sameEndpoint && !sameAgent && !server.hostKeySha256) throw new Error("Missing original host key for cleanup");
    // A moved profile can no longer authorize a command by server ID. Its sealed SSH snapshot authenticates
    // the original host for this run's cleanup only. An unchanged agent token can still address that agent.
    const ssh = sameEndpoint ? await buildSshParamsFromServer(live, live.sshKey, live.teamId)
      : sameAgent ? await buildSshParamsFromServer(server, null, server.teamId)
      // compat(remove by 2027-06-30): receipts sealed by runs before 2026-12-01 omit the origin, and SQL cannot add it to
      // a sealed receipt. Without a live binding to vouch for the host, such an endpoint must resolve to a public address.
      : await buildSshParamsFromServer({ ...server, origin: server.origin ?? "CUSTOMER", managementMode: "DIRECT" }, server.sshKey);
    const result = await execRemoteCommand({
      ...ssh,
      command: `${retire}\nrm -f -- ${files.map(shellQuote).join(" ")} || exit 1\n${buildOneTimeKeyRevokeCommand({ jobId: runId })}`,
      timeout: 60000,
    });
    assertSyncRemoteSucceeded(result, "removing temporary sync credentials");
  }));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return receipt;
}
