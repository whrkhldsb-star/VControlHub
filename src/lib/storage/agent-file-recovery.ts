import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { writeAuditLog } from "@/lib/auth/audit-log";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { isGlobalTeamManager, serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { DB_UTC_NOW } from "@/lib/db/utc-now";
import { BusinessError, ConflictError, ForbiddenError, ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";

type Tx = Prisma.TransactionClient;
type FileShare = { id: string; tokenHash: string | null };
type FenceOwner = { shareId: string; tokenHash: string };
export const readOperations = ["stat", "list", "read", "checksum"];

/** The name an unresolved write is confirmed under: a confirmation digest covers these names. */
export function fileWriteFence(serverId: string, jobId = "") {
  return `file-agent-write:${serverId}:${jobId}`;
}

// compat(remove by 2027-03-31): hub processes from before the typed fence table kept fences in settings rows
// named by fileWriteFence, owned by "share:<share>:<token hash>" or, earlier, the bare token hash. A process of
// the previous release can still write one while this release rolls out, and one rolled back to reads only
// those rows: every new fence is written to both stores, and a resolved write leaves neither.
function legacyOwner(shareId: string, tokenHash: string) {
  return `share:${shareId}:${tokenHash}`;
}

/** Fences a claimed write in a logged table: call rows are unlogged and cascade away with their share. */
export function recordFileWriteFence(tx: Tx, serverId: string, callId: string, owner: FenceOwner) {
  // Touching the server row serializes the fence with transfer and deletion, which lock it first.
  return tx.$executeRaw`
    WITH touched AS (UPDATE servers SET "updatedAt" = ${DB_UTC_NOW} WHERE id = ${serverId} RETURNING id), fenced AS (
      INSERT INTO agent_file_write_fences (id, "serverId", "shareId", "callId", "tokenHash", "createdAt")
      SELECT ${randomUUID()}, id, ${owner.shareId}, ${callId}, ${owner.tokenHash}, ${DB_UTC_NOW} FROM touched
      ON CONFLICT ("serverId", "callId") DO NOTHING
    )
    INSERT INTO settings (key, value, "updatedAt")
    SELECT ${fileWriteFence(serverId, callId)}, ${legacyOwner(owner.shareId, owner.tokenHash)}, ${DB_UTC_NOW} FROM touched
    ON CONFLICT (key) DO NOTHING`;
}

/** A final receipt from the pairing that claimed the write releases its fence. */
export async function releaseFileWriteFence(tx: Tx, serverId: string, callId: string, owner: FenceOwner) {
  await tx.agentFileWriteFence.deleteMany({
    where: { serverId, callId, tokenHash: owner.tokenHash, OR: [{ shareId: owner.shareId }, { shareId: null }] },
  });
  await tx.setting.deleteMany({ where: {
    key: fileWriteFence(serverId, callId), value: { in: [owner.tokenHash, legacyOwner(owner.shareId, owner.tokenHash)] },
  } });
}

/** Drops the fence of a delivery that was withheld before any executor received it. */
export async function dropFileWriteFence(tx: Tx, serverId: string, callId: string) {
  await tx.agentFileWriteFence.deleteMany({ where: { serverId, callId } });
  await tx.setting.deleteMany({ where: { key: fileWriteFence(serverId, callId) } });
}

/**
 * Whether a write claimed through a pairing of the server's current control identity is still running. Its
 * receipt can arrive only over that pairing, which a credential switch revokes. A share whose file Agent has
 * not polled since `freshSince` lost its executor, and its write keeps the fence.
 */
export async function hasRunningFileWrite(db: Tx, serverId: string, freshSince: Date, now = new Date()) {
  const [row] = await db.$queryRaw<Array<{ running: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM servers s
      JOIN agent_file_shares sh ON sh."serverId" = s.id AND sh."agentHash" = s."agentTokenHash"
      JOIN agent_file_calls c ON c."shareId" = sh.id AND c."tokenHash" = sh."tokenHash"
      WHERE s.id = ${serverId} AND sh."seenAt" > ${freshSince} AND c.claimed AND c.result IS NULL AND c."expiresAt" > ${now}
        AND COALESCE(c.payload->>'op', '') NOT IN (${Prisma.join(readOperations)})
    ) AS running`;
  return row?.running === true;
}

// Unknown operations are writes. Count a claimed call and its logged fence once,
// even when the sweep replaces one representation with the other mid-review.
function unresolvedWrite(serverId: string, share?: FileShare) {
  return Prisma.sql`sh."serverId" = ${serverId} AND c.claimed AND c.result IS NULL
    AND COALESCE(c.payload->>'op', '') NOT IN (${Prisma.join(readOperations)})
    ${share ? Prisma.sql`AND c."shareId" = ${share.id}` : Prisma.empty}`;
}

type Scope = { share?: FileShare; orphaned?: boolean };

/** Fences of the server: of one share (fences from before shares were recorded match its token), or of none left. */
function fenceScope(serverId: string, { share, orphaned }: Scope) {
  const server = Prisma.sql`f."serverId" = ${serverId}`;
  if (share) return Prisma.sql`${server} AND (f."shareId" = ${share.id} OR (f."shareId" IS NULL AND f."tokenHash" = ${share.tokenHash}))`;
  if (!orphaned) return server;
  return Prisma.sql`${server} AND NOT EXISTS (SELECT 1 FROM agent_file_shares sh WHERE sh."serverId" = f."serverId"
    AND (sh.id = f."shareId" OR (f."shareId" IS NULL AND sh."tokenHash" = f."tokenHash")))`;
}

// compat(remove by 2027-03-31): fences hub processes from before the typed fence table kept in settings rows.
function legacyFenceScope(serverId: string, { share, orphaned }: Scope) {
  const server = Prisma.sql`starts_with(key, ${fileWriteFence(serverId)})`;
  if (share) return Prisma.sql`${server} AND (value = ${share.tokenHash} OR starts_with(value, ${legacyOwner(share.id, "")}))`;
  if (!orphaned) return server;
  return Prisma.sql`${server} AND NOT EXISTS (SELECT 1 FROM agent_file_shares sh WHERE sh."serverId" = ${serverId}
    AND (value = sh."tokenHash" OR starts_with(value, 'share:' || sh.id || ':')))`;
}

function unresolvedKeys(serverId: string, scope: Scope = {}) {
  // A claimed call still belongs to a live share: it cascades away with it, so it is never orphaned.
  const calls = scope.orphaned ? Prisma.empty : Prisma.sql`
    SELECT ${fileWriteFence(serverId)} || c.id AS key FROM agent_file_calls c
    JOIN agent_file_shares sh ON sh.id = c."shareId"
    WHERE ${unresolvedWrite(serverId, scope.share)}
    UNION`;
  return Prisma.sql`${calls}
    SELECT ${fileWriteFence(serverId)} || f."callId" AS key FROM agent_file_write_fences f WHERE ${fenceScope(serverId, scope)}
    UNION
    SELECT key FROM settings WHERE ${legacyFenceScope(serverId, scope)}`;
}

export async function countLostFileWrites(tx: Tx, serverId: string) {
  const [row] = await tx.$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS count FROM (${unresolvedKeys(serverId)}) AS unresolved`;
  return row!.count;
}

/** The unresolved writes in scope, by name, and the digest an administrator confirms after stopping the old executor. */
async function pendingReview(tx: Tx, serverId: string, scope: Scope) {
  const rows = await tx.$queryRaw<Array<{ key: string }>>`
    SELECT key FROM (${unresolvedKeys(serverId, scope)}) AS unresolved ORDER BY key COLLATE "C"`;
  const keys = rows.map(row => row.key);
  const confirmDigest = createHash("sha256").update(JSON.stringify(keys)).digest("hex");
  return { count: keys.length, confirmDigest, keys };
}

function assertConfirmed(review: { count: number; confirmDigest: string }, options?: { fileAgentStopped?: boolean; confirmDigest?: string }) {
  if (options?.fileAgentStopped ? options.confirmDigest !== review.confirmDigest : review.count > 0) {
    const { count, confirmDigest } = review;
    throw new ConflictError(t("backend.fileAgent.lostWrites", { count }), { count, confirmDigest }, "FILE_AGENT_LOST_WRITES");
  }
}

function assertMayClearFences(session: SessionPayload) {
  if (!isGlobalTeamManager(session) && !sessionHasPermission(session, "storage:manage-node")) {
    throw new ForbiddenError(apiCopy("apiCopy.insufficient.permissions.37e6815b"));
  }
}

/**
 * Clears the unresolved writes in scope. After a confirmed review, only the writes it named: a statement sees
 * what committed before it began, so a share unmounted since the review would widen an orphaned scope.
 */
async function clearLostWrites(
  db: Tx, serverId: string, teamId: string | null, session: SessionPayload, scope: Scope = {}, confirmed?: readonly string[],
) {
  assertMayClearFences(session);
  const prefix = fileWriteFence(serverId);
  const named = (key: Prisma.Sql) => !confirmed ? Prisma.empty
    : confirmed.length ? Prisma.sql`AND (${key}) IN (${Prisma.join(confirmed)})` : Prisma.sql`AND FALSE`;
  const clearedCalls = scope.orphaned ? 0 : await db.$executeRaw`
    DELETE FROM agent_file_calls c USING agent_file_shares sh
    WHERE sh.id = c."shareId" AND ${unresolvedWrite(serverId, scope.share)} ${named(Prisma.sql`${prefix} || c.id`)}`;
  const fences = await db.$queryRaw<Array<{ key: string }>>`
    DELETE FROM agent_file_write_fences f WHERE ${fenceScope(serverId, scope)} ${named(Prisma.sql`${prefix} || f."callId"`)}
    RETURNING ${prefix} || f."callId" AS key`;
  const legacy = await db.$queryRaw<Array<{ key: string }>>`
    DELETE FROM settings WHERE ${legacyFenceScope(serverId, scope)} ${named(Prisma.sql`key`)} RETURNING key`;
  // A fence kept in both stores is one write.
  const clearedFences = new Set([...fences, ...legacy].map(row => row.key)).size;
  const detail = {
    serverId, ...(scope.share && { shareId: scope.share.id }), ...(scope.orphaned && { orphaned: true }),
    clearedCalls, clearedFences, actorUserId: session.userId,
  };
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
  const review = await pendingReview(tx, serverId, { share });
  assertConfirmed(review, options);
  if (review.count > 0) await clearLostWrites(tx, serverId, share.teamId, session, { share }, review.keys);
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

/**
 * Fences whose share was unmounted or replaced: no pairing reaches them, yet they block deleting the server.
 * The first call reports their count and digest; an administrator who stopped the old file Agent confirms both.
 */
export async function resolveOrphanedFileWrites(
  serverId: string, session: SessionPayload, options: { fileAgentStopped?: boolean; confirmDigest?: string },
) {
  assertMayClearFences(session);
  return prisma.$transaction(async tx => {
    // The server row lock excludes a concurrent claim, pairing, transfer and deletion. Unmounting a share
    // locks only its node, so the fences cleared are exactly the ones the operator confirmed.
    await tx.$queryRaw`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`;
    const server = await tx.server.findUnique({ where: { id: serverId, ...serverTeamWhere(session, "manage") }, select: { teamId: true } });
    if (!server) throw new BusinessError(t("backend.fileAgent.unavailable"));
    const review = await pendingReview(tx, serverId, { orphaned: true });
    if (review.count === 0) return { serverId, orphaned: true, clearedCalls: 0, clearedFences: 0 };
    assertConfirmed(review, options);
    const { clearedCalls, clearedFences } = await clearLostWrites(tx, serverId, server.teamId, session, { orphaned: true }, review.keys);
    return { serverId, orphaned: true, clearedCalls, clearedFences };
  });
}
