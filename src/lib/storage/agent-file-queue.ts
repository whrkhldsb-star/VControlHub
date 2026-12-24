import { createHash, randomBytes } from "node:crypto";
import { DB_UTC_NOW } from "@/lib/db/utc-now";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError, UploadOutcomeUnknownError } from "@/lib/errors";
import { FileSystemError } from "@/lib/errors/adapters";
import { t } from "@/lib/i18n/service-translations";
import { teamWhere, serverTeamWhere } from "@/lib/auth/team-scope";
import type { SessionPayload } from "@/lib/auth/session";
import { dropFileWriteFence, readOperations, recordFileWriteFence, recoverShareWrites, releaseFileWriteFence } from "./agent-file-recovery";
import { fileShareDrivers } from "./drivers/capabilities";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const unavailable = () => new BusinessError(t("backend.fileAgent.unavailable"));
const shareSelect = { id: true, tokenHash: true, seenAt: true, writable: true } as const;
type Channel = { id: string; tokenHash: string; writable: boolean };
type Tx = Prisma.TransactionClient;
type Payload = Record<string, string | number | boolean>;
export const FILE_AGENT_CLAIM_LEASE_MS = 15_000;
/** The most entries the file Agent lists in one folder: it refuses a larger one rather than cut it short. */
export const AGENT_LIST_MAX_ENTRIES = 8192;
export const FILE_AGENT_RECEIPT_GRACE_MS = 60 * 60_000;

export { countLostFileWrites, fileWriteFence, hasRunningFileWrite, resolveLostFileWrites, resolveOrphanedFileWrites } from "./agent-file-recovery";

export async function pairFileShare(
  nodeId: string, session: SessionPayload, options?: { fileAgentStopped?: boolean; confirmDigest?: string },
) {
  return prisma.$transaction(async (tx) => {
    // Rotation updates the server first, then its shares. Keep that order and
    // pin the exact binding before reading the identity that signs the pair.
    const locked = await tx.$queryRaw<Array<{ id: string; serverId: string }>>`
      SELECT sh.id, sh."serverId" FROM servers s JOIN agent_file_shares sh ON sh."serverId" = s.id
      WHERE sh."storageNodeId" = ${nodeId} FOR NO KEY UPDATE OF s`;
    const binding = locked[0];
    if (!binding) throw unavailable();
    const share = await tx.agentFileShare.findFirst({
      where: {
        id: binding.id, serverId: binding.serverId, storageNodeId: nodeId,
        node: { is: { driver: { in: fileShareDrivers }, ...teamWhere(session) } },
        server: { is: { enabled: true, managementMode: "AGENT", ...serverTeamWhere(session, "connect") } },
      },
      select: {
        id: true, tokenHash: true,
        node: { select: { teamId: true } },
        server: { select: { agentTokenHash: true, teamId: true } },
      },
    });
    if (!share?.server.agentTokenHash || share.server.teamId !== share.node.teamId) throw unavailable();
    await recoverShareWrites(tx, binding.serverId, { ...share, teamId: share.node.teamId }, session, options);
    const token = `vcf_${share.id}_${randomBytes(32).toString("hex")}`;
    // Node deletion and reconfiguration claim the node before its file binding.
    await tx.storageNode.update({
      where: { id: nodeId },
      data: {
        lastHealthyAt: null,
        lastHealthyTransport: null,
        healthStatus: "UNKNOWN",
        lastHealthCheckAt: null,
        lastHealthError: null,
        lastHealthLatencyMs: null,
      },
    });
    await tx.agentFileShare.update({
      where: { id: share.id, serverId: binding.serverId, storageNodeId: nodeId },
      data: {
        teamId: share.node.teamId,
        tokenHash: digest(token),
        agentHash: share.server.agentTokenHash,
        rootIdentity: null,
        seenAt: null,
        writable: false,
        lastReadAt: null,
        lastWriteAt: null,
      },
    });
    await tx.shareLink.updateMany({ where: { storageNodeId: nodeId, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.agentFileCall.deleteMany({ where: { shareId: share.id } });
    return token;
  });
}

// Each stage needs the preceding locked row. Pairing, transfer and node deletion
// can therefore take the same server, node and binding locks without a cycle.
async function liveChannel(tx: Tx, by: { nodeId?: string; hash?: string; serverId?: string }) {
  const [channel] = await tx.$queryRaw<Array<Channel & { serverId: string; seenAt: Date | null; rootIdentity: string | null; suspended: boolean }>>`
    WITH locked_server AS MATERIALIZED (
      SELECT s.id AS "serverId", s."teamId", s."agentTokenHash", s.enabled, sh.id AS "shareId", sh."storageNodeId", sh."tokenHash"
      FROM servers s JOIN agent_file_shares sh ON sh."serverId" = s.id
      WHERE ${by.nodeId ? Prisma.sql`sh."storageNodeId" = ${by.nodeId}` : Prisma.sql`sh."tokenHash" = ${by.hash}`}
        ${by.serverId ? Prisma.sql`AND s.id = ${by.serverId}` : Prisma.empty}
        AND s."managementMode" = 'AGENT'
      ${by.hash ? Prisma.sql`FOR NO KEY UPDATE OF s` : Prisma.sql`FOR SHARE OF s`}
    ), locked_node AS MATERIALIZED (
      SELECT s.* FROM locked_server s JOIN "StorageNode" n ON n.id = s."storageNodeId"
      WHERE n.driver::text IN (${Prisma.join(fileShareDrivers)}) AND n."teamId" IS NOT DISTINCT FROM s."teamId"
      FOR SHARE OF n
    )
    SELECT sh.id, sh."serverId", sh."tokenHash", sh.writable, sh."seenAt", sh."rootIdentity",
      NOT n.enabled OR EXISTS (SELECT 1 FROM teams WHERE id = n."teamId" AND "deletedAt" IS NOT NULL) AS suspended
    FROM locked_node n JOIN agent_file_shares sh ON sh.id = n."shareId"
    WHERE sh."serverId" = n."serverId" AND sh."storageNodeId" = n."storageNodeId"
      AND sh."tokenHash" = n."tokenHash" AND sh."agentHash" = n."agentTokenHash"
      AND sh."teamId" IS NOT DISTINCT FROM n."teamId"
    FOR UPDATE OF sh`;
  // Only a paired Agent may drain receipts while the channel is suspended.
  if (!channel || (channel.suspended && !by.hash)) return undefined;
  // Staging a credential handover locks the server row first. A statement that waited for that lock still reads
  // the snapshot it started with, so the staged slot is visible only to a statement that starts after the lock.
  const slot = await tx.agentInstallSlot.findFirst({
    where: { serverId: channel.serverId, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  return { ...channel, draining: Boolean(slot) };
}

export async function getFileChannel(nodeId: string, serverId?: string, expectedRoot?: string) {
  const channel = await prisma.$transaction((tx) => liveChannel(tx, { nodeId, serverId }));
  if (!channel || (expectedRoot !== undefined && channel.rootIdentity !== expectedRoot)) throw unavailable();
  return channel;
}

// An optional transaction guard follows the client through staging, but only fences the publish handoff.
export const agentPublishGuard = new AsyncLocalStorage<(tx: Tx) => Promise<void>>();

export async function callFileAgent(nodeId: string, channel: Channel, payload: Payload, assertHeld?: () => void) {
  const write = !readOperations.includes(String(payload.op));
  const readsFile = payload.op === "checksum" || (payload.op === "stat" && payload.step === "rename-identity");
  const ttl = readsFile || ["publish", "copy", "copy-step"].includes(String(payload.op)) ? 10 * 60_000 : 45_000;
  const expiresAt = new Date(Date.now() + ttl);
  const call = await prisma.$transaction(async (tx) => {
    if (payload.op === "publish") await agentPublishGuard.getStore()?.(tx);
    const current = await liveChannel(tx, { nodeId });
    if (
      !current?.seenAt ||
      current.tokenHash !== channel.tokenHash ||
      current.seenAt.getTime() < Date.now() - 90_000
    )
      throw unavailable();
    if (write && !current.writable) throw new ForbiddenError(t("backend.fileAgent.readOnly"));
    // A staged credential handover revokes this pairing when it activates: a write claimed now could lose its receipt.
    if (write && current.draining) throw new ConflictError(t("backend.concurrency.lockBusy"));
    const count = await tx.agentFileCall.count({ where: { shareId: current.id, expiresAt: { gt: new Date() } } });
    if (count >= 16) throw new BusinessError(t("backend.storage.finalizationBusy"));
    assertHeld?.();
    const queued = await tx.agentFileCall.create({
      data: { shareId: current.id, tokenHash: current.tokenHash, payload, expiresAt },
      select: { id: true },
    });
    assertHeld?.();
    return queued;
  });
  let result: Prisma.JsonValue = null;
  try {
    for (let pause = 40; Date.now() < expiresAt.getTime(); pause = Math.min(600, pause * 1.4)) {
      const row = await prisma.agentFileCall.findUnique({ where: { id: call.id }, select: { result: true } }).catch(error => {
        // A transient read failure must also cancel work that has not been claimed.
        if (!write) throw error;
        return null;
      });
      if (!row || row.result !== null) {
        result = row?.result ?? null;
        break;
      }
      await delay(pause);
    }
    if (result === null && write) {
      // The same row lock serializes a last-moment receipt, a claim and cancellation.
      const settled = await prisma.$transaction(async tx => {
        const [row] = await tx.$queryRaw<Array<{ result: Prisma.JsonValue; claimed: boolean }>>`
          SELECT result, claimed FROM agent_file_calls
          WHERE id = ${call.id} AND "shareId" = ${channel.id} AND "tokenHash" = ${channel.tokenHash} FOR UPDATE`;
        if (row?.claimed === false && row.result === null) await tx.agentFileCall.deleteMany({ where: { id: call.id } });
        return row;
      }).catch(() => null);
      if (!settled || (settled.result === null && settled.claimed)) {
        throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
      }
      result = settled.result;
    }
    if (result === null) throw unavailable();
    // Suspension accepts in-flight receipts only from the original pairing. A write that has a receipt
    // may have happened: a failed lookup must not read as a refusal that is safe to retry.
    let current: { tokenHash: string | null } | null;
    try {
      current = await prisma.agentFileShare.findUnique({ where: { id: channel.id }, select: { tokenHash: true } });
    } catch (error) {
      if (write) throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
      throw error;
    }
    if (current?.tokenHash !== channel.tokenHash) {
      if (write) throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
      throw unavailable();
    }
    return fileAgentReply(payload, result);
  } finally {
    // Best effort: the sweep removes an expired row, and a failed cleanup must never replace the outcome above.
    if (!write || result !== null) {
      try { await prisma.agentFileCall.deleteMany({ where: { id: call.id } }); } catch { /* swept after expiry */ }
    }
  }
}

function fileAgentReply(payload: Payload, result: Prisma.JsonValue) {
  const reply = result as Record<string, unknown>;
  if (reply.error === "missing") throw new FileSystemError("ENOENT", t("backend.fileAgent.missing"));
  if (payload.op === "rmdir") {
    if (reply.error === "exists") throw new ConflictError(t("backend.storage.recycledDirectoryConflict"));
    if (reply.error === "changed") throw new ConflictError(t("backend.storage.recycleBatchChanged"));
  }
  if (reply.error === "invalid" && payload.op === "copy-step") throw new BusinessError(t("backend.fileAgent.copyUpgrade"));
  // The Agent refuses a listing it would have to cut short: more entries than it lists, or names too long to send.
  if (reply.error === "invalid" && payload.op === "list") throw new BusinessError(t("backend.fileAgent.directoryTooLarge", { max: AGENT_LIST_MAX_ENTRIES }));
  if (reply.error === "unknown") throw new UploadOutcomeUnknownError(t("backend.storage.uploadOutcomeUnknown"));
  if (reply.error) throw new BusinessError(t("backend.fileAgent.refused"));
  return reply;
}

export async function sweepExpiredFileAgentCalls(now = new Date()) {
  const grace = new Date(now.getTime() - FILE_AGENT_RECEIPT_GRACE_MS);
  // A claimed write that outlived its receipt grace keeps a fence.
  const rows = await prisma.$queryRaw<Array<{ count: number }>>`
    WITH swept AS (
      DELETE FROM agent_file_calls c USING agent_file_shares s
      WHERE c."shareId" = s.id AND c."expiresAt" <= ${now}
        AND (NOT c.claimed OR c.result IS NOT NULL OR c.payload->>'op' IN (${Prisma.join(readOperations)}) OR c."expiresAt" <= ${grace})
      RETURNING c.id, s."serverId", c."shareId", c.claimed, c.result, c.payload, c."tokenHash"
    ), lost AS (
      SELECT id, "serverId", "shareId", "tokenHash" FROM swept
      WHERE claimed AND result IS NULL AND COALESCE(payload->>'op','') NOT IN (${Prisma.join(readOperations)})
    ), fenced AS (
      INSERT INTO agent_file_write_fences (id, "serverId", "shareId", "callId", "tokenHash", "createdAt")
      SELECT gen_random_uuid()::text, "serverId", "shareId", id, "tokenHash", ${DB_UTC_NOW} FROM lost
      ON CONFLICT ("serverId", "callId") DO NOTHING
    )
    SELECT count(*)::int AS count FROM swept`;
  return rows[0]!;
}

export async function recordVerifiedFileRead(channel: Channel) {
  await prisma.agentFileShare.updateMany({
    where: { id: channel.id, tokenHash: channel.tokenHash },
    data: { lastReadAt: new Date() },
  });
}

type Receipt = { id: string; result: Record<string, Prisma.InputJsonValue | null> };
export function parseFileCredential(authorization: string | null) {
  const match = /^Bearer (vcf_[a-z0-9]{16,40}_[a-f0-9]{64})$/.exec(authorization ?? "");
  return match ? digest(match[1]!) : null;
}
export async function pollFileAgent(hash: string, rootIdentity: string, writable: boolean, receipt?: Receipt, deliveryVersion = 1) {
  return prisma.$transaction(async (tx) => {
    const share = await liveChannel(tx, { hash });
    if (!share || (share.rootIdentity && share.rootIdentity !== rootIdentity)) return null;
    const now = new Date();
    const observed: { lastReadAt?: Date; lastWriteAt?: Date } = {};
    if (receipt) {
      // Serialize with the atomic sweep before acknowledging its durable fence.
      await tx.$queryRaw`SELECT id FROM agent_file_calls WHERE id = ${receipt.id} AND "shareId" = ${share.id} FOR UPDATE`;
      // An "unknown" receipt means the agent restarted mid-write without a final receipt: keep the durable fence.
      if (receipt.result.error !== "unknown") {
        await releaseFileWriteFence(tx, share.serverId, receipt.id, { shareId: share.id, tokenHash: hash });
      }
      const where = {
        id: receipt.id,
        shareId: share.id,
        tokenHash: hash,
        claimed: true,
        result: { equals: Prisma.DbNull },
      };
      const call = await tx.agentFileCall.findFirst({ where, select: { payload: true, expiresAt: true } });
      if (call) {
        const { op, step } = call.payload as Payload;
        if (call.expiresAt > now || (!readOperations.includes(String(op)) && call.expiresAt.getTime() + FILE_AGENT_RECEIPT_GRACE_MS > now.getTime())) {
          const completed = await tx.agentFileCall.updateMany({ where, data: { payload: {}, result: receipt.result } });
          if (completed.count && !receipt.result.error && (op === "publish" || op === "copy" || (op === "copy-step" && step === "promote"))) {
            observed.lastWriteAt = now;
          }
        } else if (!readOperations.includes(String(op))) {
          // Receipt is past retention. Prevent the sweep from backfilling a fence for completed work.
          await tx.agentFileCall.updateMany({ where, data: { claimed: false, payload: {} } });
        }
      }
    }
    if (share.suspended) {
      if (observed.lastWriteAt) {
        await tx.agentFileShare.update({ where: { id: share.id }, data: observed, select: shareSelect });
      }
      return { job: null };
    }
    if (
      !share.seenAt ||
      now.getTime() - share.seenAt.getTime() >= 20_000 ||
      share.writable !== writable ||
      Object.keys(observed).length
    ) {
      await tx.agentFileShare.update({
        where: { id: share.id },
        data: { seenAt: now, rootIdentity, writable, ...observed },
        select: shareSelect,
      });
    }
    // Only delivery-version-2 Agents persist job IDs. A file Agent installed by an earlier release still polls with
    // version 1 (the hub sets no version floor): its claim has no lease and must never be replayed across an upgrade
    // or to a downgraded Agent.
    const leasedDelivery = deliveryVersion === 2;
    const readsOnly = { OR: readOperations.map(op => ({ payload: { path: ["op"], equals: op } })) };
    const eligible = {
      shareId: share.id, tokenHash: hash, expiresAt: { gt: now }, result: { equals: Prisma.DbNull },
      ...(writable ? {} : { AND: [readsOnly] }),
      OR: [
        // While a credential handover is staged the Agent drains: it may resume a write it already
        // claimed, but takes no new one.
        share.draining ? { claimed: false, ...readsOnly } : { claimed: false },
        ...(leasedDelivery ? [{ payload: { path: ["claimLeaseUntilMs"], lte: now.getTime() } }] : []),
      ],
    };
    const next = await tx.agentFileCall.findFirst({
      where: eligible, orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
      select: { id: true, payload: true, expiresAt: true },
    });
    if (!next) return { job: null };
    const operation = { ...next.payload as Payload };
    delete operation.claimLeaseUntilMs;
    // liveChannel serializes polls for this share. The conditional update
    // also handles a caller cancelling its unclaimed row in the meantime.
    const remainingMs = next.expiresAt.getTime() - Date.now();
    if (remainingMs <= 0) return { job: null };
    const claimed = await tx.agentFileCall.updateMany({
      where: { ...eligible, id: next.id },
      data: { claimed: true, ...(leasedDelivery ? { payload: { ...operation, claimLeaseUntilMs: now.getTime() + FILE_AGENT_CLAIM_LEASE_MS } } : {}) },
    });
    if (!claimed.count) return { job: null };
    if (!readOperations.includes(String(operation.op))) {
      await recordFileWriteFence(tx, share.serverId, next.id, { shareId: share.id, tokenHash: hash });
    }
    const deliveryMs = next.expiresAt.getTime() - Date.now();
    if (deliveryMs <= 0) {
      if (!("claimLeaseUntilMs" in (next.payload as Payload))) {
        // No previous executor. This transaction withheld the first delivery.
        await tx.agentFileCall.deleteMany({ where: { id: next.id } });
        await dropFileWriteFence(tx, share.serverId, next.id);
      }
      return { job: null };
    }
    return { job: { id: next.id, remainingMs: deliveryMs, operation } };
  });
}
