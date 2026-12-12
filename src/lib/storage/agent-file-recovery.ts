import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit/service";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager, serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { BusinessError, ConflictError, ForbiddenError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";

type Tx = Prisma.TransactionClient;
type FileShare = { id: string; tokenHash: string | null };
export const readOperations = ["stat", "list", "read", "checksum"];

export function fileWriteFence(serverId: string, jobId = "") {
  return `file-agent-write:${serverId}:${jobId}`;
}

export function fenceOwner(shareId: string, tokenHash: string) {
  return `share:${shareId}:${tokenHash}`;
}

// Unknown operations are writes. Count a claimed call and its logged fence once,
// even when the sweep replaces one representation with the other mid-review.
function unresolvedWrite(serverId: string, share?: FileShare) {
  return Prisma.sql`sh."serverId" = ${serverId} AND c.claimed AND c.result IS NULL
    AND COALESCE(c.payload->>'op', '') NOT IN (${Prisma.join(readOperations)})
    ${share ? Prisma.sql`AND c."shareId" = ${share.id}` : Prisma.empty}`;
}

function fenceScope(serverId: string, share?: FileShare) {
  const server = Prisma.sql`starts_with(key, ${fileWriteFence(serverId)})`;
  if (!share) return server;
  // Old fences stored only the paired token hash. New fences also survive a control rotation.
  return Prisma.sql`${server} AND (value = ${share.tokenHash} OR starts_with(value, ${fenceOwner(share.id, "")}))`;
}

function unresolvedKeys(serverId: string, share?: FileShare) {
  return Prisma.sql`
    SELECT ${fileWriteFence(serverId)} || c.id AS key FROM agent_file_calls c
    JOIN agent_file_shares sh ON sh.id = c."shareId"
    WHERE ${unresolvedWrite(serverId, share)}
    UNION
    SELECT key FROM settings WHERE ${fenceScope(serverId, share)}`;
}

export async function countLostFileWrites(tx: Tx, serverId: string) {
  const [row] = await tx.$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS count FROM (${unresolvedKeys(serverId)}) AS unresolved`;
  return row!.count;
}

async function clearLostWrites(db: Tx, serverId: string, teamId: string | null, session: SessionPayload, share?: FileShare) {
  if (!isGlobalTeamManager(session) && !sessionHasPermission(session, "storage:manage-node")) {
    throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  }
  const clearedCalls = await db.$executeRaw`
    DELETE FROM agent_file_calls c USING agent_file_shares sh
    WHERE sh.id = c."shareId" AND ${unresolvedWrite(serverId, share)}`;
  const clearedFences = await db.$executeRaw`DELETE FROM settings WHERE ${fenceScope(serverId, share)}`;
  const detail = { serverId, ...(share && { shareId: share.id }), clearedCalls, clearedFences, actorUserId: session.userId };
  await writeAuditLog({
    actorType: "USER", actorId: session.userId, action: "storage.file_agent_fences_resolved",
    severity: "CRITICAL", teamId, detail,
  }, db);
  return detail;
}

/** Pairing holds the server lock and rotates only this share. */
export async function recoverShareWrites(
  tx: Tx, serverId: string, share: FileShare & { teamId: string | null }, session: SessionPayload,
  options?: { fileAgentStopped?: boolean; confirmDigest?: string },
) {
  const rows = await tx.$queryRaw<Array<{ key: string }>>`
    SELECT key FROM (${unresolvedKeys(serverId, share)}) AS unresolved ORDER BY key COLLATE "C"`;
  const count = rows.length;
  const confirmDigest = createHash("sha256").update(JSON.stringify(rows.map(row => row.key))).digest("hex");
  if (options?.fileAgentStopped ? options.confirmDigest !== confirmDigest : count > 0) {
    throw new ConflictError(t("backend.fileAgent.lostWrites", { count }), { count, confirmDigest }, "FILE_AGENT_LOST_WRITES");
  }
  if (count > 0) await clearLostWrites(tx, serverId, share.teamId, session, share);
}

/** Server-wide recovery for a stopped executor, including orphaned shares during transfer. */
export async function resolveLostFileWrites(
  serverId: string, session: SessionPayload, options: { fileAgentStopped: true }, tx?: Tx,
) {
  if (options?.fileAgentStopped !== true) throw new ValidationError(t("backend.fileAgent.stopRequired"));
  const resolve = async (db: Tx) => {
    if (!tx) await db.$queryRaw`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`;
    const server = await db.server.findUnique({
      where: { id: serverId, ...(!tx && serverTeamWhere(session, "connect")) },
      select: { teamId: true },
    });
    if (!server) throw new BusinessError(t("backend.fileAgent.unavailable"));
    return clearLostWrites(db, serverId, server.teamId, session);
  };
  return tx ? resolve(tx) : prisma.$transaction(resolve);
}
