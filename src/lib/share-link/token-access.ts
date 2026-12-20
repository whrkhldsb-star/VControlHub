import { Prisma } from "@prisma/client";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { prisma } from "@/lib/db";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { serviceT } from "@/lib/i18n/service-locale";
import { t } from "@/lib/i18n/service-translations";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { recordShareAccess } from "./access-logs";
import { hashShareToken, verifySharePassword } from "./credentials";
import { shareDownloadLimitReached, SharePasswordIncorrectError, SharePasswordRequiredError } from "./download-accounting";
import { sharePasswordFingerprint } from "./download-ticket";
import { assertShareTargetNotDeleted, SHARE_STORAGE_NODE_INCLUDE, shareIgnoresCase, shareRoot } from "./storage-target";

async function assertShareCreatorAccess(share: {
  createdBy: string | null;
  teamId: string | null;
  storageNodeId: string;
  path: string;
}) {
  const creator = share.createdBy && await loadJobOwnerSession(share.createdBy, share.teamId);
  if (!creator || !sessionHasPermission(creator, "storage:read") || !(await assertStorageAccess({
    session: creator, storageNodeId: share.storageNodeId, relativePath: share.path, operation: "read",
  })).allowed) {
    throw new NotFoundError((await serviceT())("backend.shareLink.notFoundOrRevoked"));
  }
}

async function loadActiveShare(token: string) {
  const t = await serviceT();
  // Prisma may fetch the included node in a second statement. It must be the same snapshot as revokedAt.
  const share = await prisma.$transaction(tx => tx.shareLink.findUnique({
    where: { tokenHash: hashShareToken(token) }, include: SHARE_STORAGE_NODE_INCLUDE,
  }), { isolationLevel: "RepeatableRead" });
  if (!share || share.revokedAt || share.teamId !== share.storageNode?.teamId ||
      (share.agentRootIdentity ?? null) !== shareRoot(share.storageNode)) throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  if (share.expiresAt && share.expiresAt.getTime() < Date.now()) throw new ValidationError(t("backend.shareLink.expired"));
  // A deleted customer is hidden with its data until restored: its public
  // links stop serving its files rather than outlive it.
  const teamIds = [share.teamId, share.storageNode?.teamId].filter((id): id is string => Boolean(id));
  if (teamIds.length > 0 && (await prisma.team.count({ where: { id: { in: teamIds }, deletedAt: { not: null } } })) > 0) {
    throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  }
  await assertShareTargetNotDeleted(share.storageNodeId, share.path, share.storageNode.driver, shareIgnoresCase(share.storageNode));
  await assertShareCreatorAccess(share);
  return share;
}

/** Verify a share password without claiming a download quota. */
export async function authorizeShareDownload(
  token: string,
  password: string | undefined,
  context?: { ip?: string; userAgent?: string },
) {
  const t = await serviceT();
  const share = await loadActiveShare(token);
  if (share.permissionLevel === "preview") throw new ForbiddenError(t("backend.shareLink.previewOnly"));
  if (share.passwordHash) {
    if (!password || !(await verifySharePassword(password, share.passwordHash))) {
      await recordShareAccess({ shareLinkId: share.id, action: "password_attempt", ip: context?.ip, userAgent: context?.userAgent });
      throw password
        ? new SharePasswordIncorrectError(t("backend.shareLink.passwordIncorrect"))
        : new SharePasswordRequiredError(t("backend.shareLink.passwordRequired"));
    }
  }
  return share;
}

type TicketGrant = {
  /** The share an unlock ticket names (readShareDownloadTicket). */
  authorizedShareId?: string | null;
  /**
   * The fingerprint of the password the ticket was issued for. Given (null for an older ticket), a protected
   * share accepts the ticket only for its current password: changing the password ends every unlock.
   */
  authorizedPasswordFingerprint?: string | null;
};

/** Whether an unlock ticket opens this share. */
function ticketOpensShare(share: { id: string; passwordHash: string | null }, grant?: TicketGrant | null) {
  if (!grant?.authorizedShareId || grant.authorizedShareId !== share.id) return false;
  if (grant.authorizedPasswordFingerprint === undefined || !share.passwordHash) return true;
  return grant.authorizedPasswordFingerprint === sharePasswordFingerprint(share.passwordHash);
}

export async function resolveShareToken(
  token: string,
  password?: string,
  context?: { ip?: string; userAgent?: string },
  /**
   * `claimDownload: false` checks everything a download would (password,
   * expiry, the download limit) without counting or logging a download: a
   * HEAD request only asks about the file.
   * `ignoreDownloadLimit` leaves the limit to the caller, which knows whether
   * this browser was already counted for the file it asks for again.
   */
  options?: TicketGrant & {
    claimDownload?: boolean;
    ignoreDownloadLimit?: boolean;
    /**
     * The caller serves the file inline only, as a preview-only link allows: such a link is
     * resolved instead of refused. The caller must not count or offer it as a download.
     */
    allowPreview?: boolean;
  },
) {
  const t = await serviceT();
  const share = await loadActiveShare(token);
  if (share.permissionLevel === "preview" && !options?.allowPreview) throw new ForbiddenError(t("backend.shareLink.previewOnly"));
  const hasTicketAuthorization = ticketOpensShare(share, options);
  if (share.passwordHash && !hasTicketAuthorization) {
    if (!password) {
      await recordShareAccess({ shareLinkId: share.id, action: "password_attempt", ip: context?.ip, userAgent: context?.userAgent });
      throw new SharePasswordRequiredError(t("backend.shareLink.passwordRequired"));
    }
    if (!(await verifySharePassword(password, share.passwordHash))) {
      await recordShareAccess({ shareLinkId: share.id, action: "password_attempt", ip: context?.ip, userAgent: context?.userAgent });
      throw new SharePasswordIncorrectError(t("backend.shareLink.passwordIncorrect"));
    }
  }
  if (options?.claimDownload === false) {
    if (!options.ignoreDownloadLimit && shareDownloadLimitReached(share)) throw new ValidationError(t("backend.shareLink.maxDownloadsExceeded"));
    return share;
  }
  // A claim may wait behind a revocation or another download. Evaluate the database clock and
  // remaining allowance on the locked row, including when the link expires during that wait.
  const claimed = await prisma.$queryRaw<{ path: string }[]>(Prisma.sql`
    WITH candidate AS MATERIALIZED (
      SELECT id, "revokedAt", "expiresAt", "maxDownloads", "accessCount"
      FROM share_links WHERE id = ${share.id} FOR UPDATE
    )
    UPDATE share_links AS s SET "accessCount" = c."accessCount" + 1, "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
    FROM candidate c WHERE s.id = c.id AND c."revokedAt" IS NULL
      AND (c."expiresAt" IS NULL OR c."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC'))
      AND (c."maxDownloads" IS NULL OR c."accessCount" < c."maxDownloads")
    RETURNING s.path
  `);
  if (!claimed.length) {
    if (share.maxDownloads != null) throw new ValidationError(t("backend.shareLink.maxDownloadsExceeded"));
    throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  }
  return { ...share, path: claimed[0]!.path };
}

export async function recordShareDownload(share: { id: string; storageNodeId: string; path: string }, receipt: string, ip?: string, userAgent?: string) {
  const claimed = await prisma.$queryRaw<{ id: string }[]>`WITH candidate AS MATERIALIZED (
    SELECT * FROM share_links WHERE id = ${share.id} FOR UPDATE
  ), claimed AS (
    UPDATE share_links s SET "accessCount" = c."accessCount" + 1, "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
    FROM candidate c WHERE s.id = c.id AND c."storageNodeId" = ${share.storageNodeId} AND c.path = ${share.path}
      AND c."revokedAt" IS NULL AND (c."expiresAt" IS NULL OR c."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC'))
      AND (c."maxDownloads" IS NULL OR c."accessCount" < c."maxDownloads") RETURNING s.id
  ) INSERT INTO share_access_logs (id, "shareLinkId", action, ip, "userAgent", "accessedAt")
    SELECT ${receipt}, id, 'download', ${ip ?? null}, ${userAgent ?? null}, (clock_timestamp() AT TIME ZONE 'UTC') FROM claimed RETURNING id`;
  if (!claimed.length) throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
}

/**
 * Compensate a prior resolveShareToken quota claim when delivery fails before
 * any bytes are streamed (missing object, bad path, SSH/archive errors).
 * Decrements accessCount only when still > 0 so concurrent claims stay safe.
 */
export async function releaseShareQuotaClaim(shareLinkId: string, receipt: string): Promise<void> {
  await prisma.$transaction(async tx => {
    // A lost acknowledgement can race the original INSERT. The unique receipt either waits for
    // that transaction or prevents it from charging later, even if no log was visible yet.
    await tx.$executeRaw`INSERT INTO share_access_logs (id, "shareLinkId", action, "accessedAt")
      SELECT ${receipt}, id, 'delivery_failed', (clock_timestamp() AT TIME ZONE 'UTC') FROM share_links WHERE id = ${shareLinkId}
      ON CONFLICT (id) DO NOTHING`;
    await tx.$executeRaw`WITH refunded AS (
      UPDATE share_access_logs SET action = 'delivery_failed' WHERE id = ${receipt} AND "shareLinkId" = ${shareLinkId}
        AND action = 'download' RETURNING "shareLinkId"
    ) UPDATE share_links s SET "accessCount" = "accessCount" - 1 FROM refunded r WHERE s.id = r."shareLinkId"`;
  });
}

/**
 * 只读解析分享 token，用于落地页展示，不递增访问计数。
 * 真正的下载（/api/share/[token]）才会通过 resolveShareToken 计数。
 */
export async function peekShareToken(
  token: string,
  context?: TicketGrant & { ip?: string; userAgent?: string; password?: string },
) {
  const t = await serviceT();
  const share = await loadActiveShare(token);

  const hasPassword = Boolean(share.passwordHash);
  if (hasPassword && !ticketOpensShare(share, context)) {
    if (!context?.password) {
      // Password-gated links must not leak path / node / directory listings on the landing page.
      await recordShareAccess({
        shareLinkId: share.id,
        action: "view",
        ip: context?.ip,
        userAgent: context?.userAgent,
      });
      return {
        id: share.id,
        entryType: share.entryType,
        name: share.name,
        path: "",
        permissionLevel: share.permissionLevel,
        expiresAt: share.expiresAt,
        revokedAt: share.revokedAt,
        hasPassword: true as const,
        locked: true as const,
        limitReached: shareDownloadLimitReached(share),
        storageNode: { id: share.storageNodeId, name: "•", driver: share.storageNode?.driver ?? "LOCAL" },
      };
    }
    if (!share.passwordHash || !(await verifySharePassword(context.password, share.passwordHash))) {
      await recordShareAccess({
        shareLinkId: share.id,
        action: "password_attempt",
        ip: context?.ip,
        userAgent: context?.userAgent,
      });
      throw new ValidationError(t("backend.shareLink.passwordIncorrect"));
    }
  }

  await recordShareAccess({ shareLinkId: share.id, action: "view", ip: context?.ip, userAgent: context?.userAgent });
  return { ...share, hasPassword, locked: false as const };
}
