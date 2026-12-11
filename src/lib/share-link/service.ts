import { isWindowsStorageBasePath } from "@/lib/storage/path-utils";
import { noRecycledAncestorSql } from "@/lib/storage/archive-access";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { pathEquals, pathStartsWith } from "@/lib/storage/path-filter";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

/** Async scrypt: runs on the libuv pool instead of blocking the event loop (~90 ms per call). */
const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
import { activeCustomerTeamWhere, lockLiveCustomer, seesAllCustomers, shareLinkTeamWhere, storageNodeTeamWhere } from "@/lib/auth/team-scope";
import { writeAuditLog } from "@/lib/audit/service";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { t as pageT } from "@/lib/i18n/translations";
import { PERMISSIONS } from "@/lib/auth/rbac";
import { withAccountTransaction } from "@/lib/user/admin-invariant";

import { Prisma } from "@prisma/client";
import { usesWindowsOpenSsh, type StorageSshCredentialNode } from "@/lib/storage/ssh-credentials";
import { sameStorageRoot, storageRootSelect, type StorageRoot } from "@/lib/storage/node-root";
import { prisma } from "@/lib/db";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { shareDownloadLimitReached, SharePasswordIncorrectError, SharePasswordRequiredError } from "@/lib/share-link/download-accounting";
import { serviceT } from "@/lib/i18n/service-locale";
import { SHARE_BATCH_MAX, type InactiveShareScope } from "@/lib/share-link/policy";
import { sharePasswordFingerprint } from "@/lib/share-link/download-ticket";
import { apiCopy } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { createLogger } from "@/lib/logging";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { storageAccessDeniedCopy } from "@/lib/storage/access-denied";
import { isStorageStagingPath, storageStagingPathRegex } from "@/lib/storage/staging-paths";
import { hasCaseInsensitiveLocalPaths, normalizeStorageRelativePath } from "@/lib/storage/path-utils";
import { syncLocalDirectoryEntries } from "@/lib/storage/local-sync";
import { syncSftpDirectoryEntries } from "@/lib/storage/sftp-sync";
import { indexStorageTree, type RecursiveIndexLimits, type RecursiveIndexResult } from "@/lib/storage/recursive-index";
import type { SessionPayload } from "@/lib/auth/session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { loadJobOwnerSession } from "@/lib/api-token/authorization";
import { getReadableStorageScope } from "@/lib/storage/readable-scope";
import type { TeamSession } from "@/lib/auth/team-scope";
const logger = createLogger("share-link");

export function hashShareToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function normalizeSharePath(path: string) {
  const portable = path.replace(/\\/g, "/");
  if (/^(?:[a-z]:|\/\/)/i.test(portable)) throw new ValidationError(t("backend.shareLink.invalidSharePath"));
  const normalized = normalizeStorageRelativePath(portable.replace(/^\//, ""));
  if (!normalized.ok) throw new ValidationError(t("backend.shareLink.invalidSharePath"));
  return normalized.path;
}

/** Indexed paths already identify a particular file. Reject any rewrite of a legacy name. */
function indexedSharePath(path: string) {
  const normalized = normalizeSharePath(path);
  if (normalized !== path) throw new ValidationError(t("backend.shareLink.invalidSharePath"));
  return path;
}

export async function hashSharePassword(password: string) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

export async function verifySharePassword(password: string, stored: string) {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1]!, "hex");
  const expected = Buffer.from(parts[2]!, "hex");
  if (salt.length === 0 || expected.length === 0) return false;
  const computed = await scryptAsync(password, salt, expected.length);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

const SHARE_STORAGE_NODE_INCLUDE = {
  storageNode: {
    include: {
      agentFileShare: { select: { rootIdentity: true } },
      server: {
        include: { sshKey: true },
      },
    },
  },
} as const;

export function shareIgnoresCase(node: { driver: string; basePath?: string | null } & Partial<StorageSshCredentialNode>) {
  return hasCaseInsensitiveLocalPaths(node.driver) || (node.driver === "SFTP" && (
    node.server?.operatingSystem === "WINDOWS"
    || Boolean(node.basePath && isWindowsStorageBasePath(node.basePath))
    || (Boolean(node.server) && usesWindowsOpenSsh({ host: node.host ?? null, hostKeySha256: node.hostKeySha256 ?? null, server: node.server ?? null }))
  ));
}

export async function assertShareTargetNotDeleted(
  storageNodeId: string,
  relativePath: string,
  driver: string, windowsRemote = false,
): Promise<void> {
  // The file itself or any folder above it may be in the trash: the bytes of a trashed folder's files stay on disk.
  const segments = typeof relativePath === "string" ? relativePath.split("/").filter(Boolean) : [];
  const path = segments.join("/");
  const caseInsensitive = windowsRemote || hasCaseInsensitiveLocalPaths(driver);
  if (isStorageStagingPath(caseInsensitive ? path.toLowerCase() : path)) {
    throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  }
  const paths = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  const trashed = await prisma.fileEntry.findFirst({
    where: { storageNodeId, relativePath: { in: paths.length ? paths : [relativePath], ...(caseInsensitive ? { mode: "insensitive" } : {}) }, isDeleted: true },
    select: { id: true },
  });
  if (trashed) {
    throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  }
}

export async function assertShareStillAt(id: string, storageNodeId: string, path: string) {
  const [active] = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM share_links
    WHERE id = ${id} AND "storageNodeId" = ${storageNodeId} AND path = ${path}
      AND "revokedAt" IS NULL AND ("expiresAt" IS NULL OR "expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC'))`;
  if (!active) throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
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

async function recordShareAccess(input: {
  shareLinkId: string;
  action: string;
  ip?: string;
  userAgent?: string;
}) {
  try {
    // Prefer direct model access; fall back to delegate lookup for older
    // Prisma client shapes so access logs never silently no-op.
    const model =
      prisma.shareAccessLog ??
      (prisma as unknown as { shareAccessLog?: typeof prisma.shareAccessLog }).shareAccessLog;
    if (!model?.create) {
      logger.warn("shareAccessLog model unavailable; access log skipped", {
        shareLinkId: input.shareLinkId,
        action: input.action,
      });
      return;
    }
    await model.create({
      data: {
        shareLinkId: input.shareLinkId,
        action: input.action,
        ip: input.ip ?? null,
        userAgent: input.userAgent ?? null,
      },
    });
  } catch (error) {
    logger.warn("Failed to record share access log", {
      shareLinkId: input.shareLinkId,
      action: input.action,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

type SharePolicy = {
  expiresInHours?: number;
  maxDownloads?: number | null;
  password?: string;
  permissionLevel?: "preview" | "download";
};

/** A preview-only link has no downloads to count or to protect. */
async function assertSharePolicy(policy: SharePolicy) {
  if (policy.password !== undefined && !policy.password.trim()) throw new ValidationError(t("backend.shareLink.passwordRequired"));
  if (policy.permissionLevel === "preview" && (policy.password || policy.maxDownloads != null)) {
    const translate = await serviceT();
    throw new ValidationError(translate("api.share.previewPolicyConflict"));
  }
}

/** The row of a new share and the token that opens it; only the token's hash is stored. */
const shareNodeSelect = { ...storageRootSelect, teamId: true, server: { select: { host: true, port: true, username: true, operatingSystem: true } }, agentFileShare: { select: { rootIdentity: true } } } as const;

function shareRoot(node: { driver: string; agentFileShare?: { rootIdentity: string | null } | null }) {
  if (node.driver !== "AGENT") return null;
  const identity = node.agentFileShare?.rootIdentity;
  if (!identity?.startsWith("v2:")) throw new ValidationError(t("backend.fileAgent.unavailable"));
  return identity;
}

function newShareRow(input: {
  createdBy: string;
  storageNodeId: string;
  /** The customer of the storage node (see createShareLink). */
  teamId: string | null;
  agentRootIdentity: string | null;
  path: string;
  entryType?: "FILE" | "DIRECTORY";
  name?: string;
  policy: SharePolicy;
  passwordHash: string | null;
}) {
  const token = randomBytes(36).toString("base64url").slice(0, 48);
  const data = {
    tokenHash: hashShareToken(token),
    storageNodeId: input.storageNodeId,
    path: input.path,
    entryType: input.entryType ?? ("FILE" as const),
    name: input.name ?? input.path.split("/").filter(Boolean).pop() ?? input.path,
    expiresAt: input.policy.expiresInHours ? new Date(Date.now() + input.policy.expiresInHours * 60 * 60 * 1000) : null,
    maxDownloads: input.policy.maxDownloads ?? null,
    passwordHash: input.passwordHash,
    permissionLevel: input.policy.permissionLevel ?? "download",
    createdBy: input.createdBy,
    teamId: input.teamId,
    agentRootIdentity: input.agentRootIdentity,
  };
  return { token, data };
}

/**
 * The row carries credential material (tokenHash locates the public token's
 * storage; passwordHash is an offline-dictionary-attack target). Strip both
 * from anything a caller might serialize — the plaintext token in the return
 * value is the only credential the creator needs.
 */
function withoutShareSecrets<Row extends { tokenHash: string; passwordHash: string | null }>(share: Row) {
  const { tokenHash: _tokenHash, passwordHash: _passwordHash, ...safeShare } = share;
  return safeShare;
}

type ShareEntryBinding = { id: string; storageNodeId: string; relativePath: string; updatedAt: Date };
type ShareNode = Prisma.StorageNodeGetPayload<{ select: typeof shareNodeSelect }>;

/** Hold the authorized roots until insert commits. A concurrent rebind either revokes these links or wins first. */
async function insertShareRows(session: SessionPayload, rows: ReturnType<typeof newShareRow>[], bindings: Map<string, ShareNode>, entries: ShareEntryBinding[] = []) {
  return withAccountTransaction(async (tx) => {
    // Membership exit locks customers, then the account. Serializable isolation
    // also fences a removal whose snapshot predates our committed inserts.
    const teams = [...new Set(rows.map(row => row.data.teamId))];
    for (const teamId of teams.filter((id): id is string => id !== null).sort()) await lockLiveCustomer(tx, teamId);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${session.userId} FOR SHARE`;
    for (const teamId of teams) {
      const live = await loadJobOwnerSession(session.userId, teamId, tx);
      if (!live || !sessionHasPermission(live, "share:create") || !sessionHasPermission(session, "share:create")) throw new ForbiddenError(storageAccessDeniedCopy("no_access"));
      const actor = { ...live, roles: live.roles.filter(role => session.roles.includes(role)),
        permissions: PERMISSIONS.filter(p => sessionHasPermission(live, p) && sessionHasPermission(session, p)) };
      for (const { data } of rows.filter(row => row.data.teamId === teamId)) {
        const access = await assertStorageAccess({ session: actor, storageNodeId: data.storageNodeId, relativePath: data.path, operation: "read" }, tx);
        if (!access.allowed) throw new ForbiddenError(storageAccessDeniedCopy(access.reason));
      }
    }
    // Server profile updates take the server lock before updating any bound node. Use the same order.
    const sftp = [...bindings.values()].filter(node => node.driver === "SFTP" && node.serverId);
    if (sftp.length) {
      const servers = await tx.$queryRaw<(NonNullable<ShareNode["server"]> & { id: string })[]>`
        SELECT id, host, port, username, "operatingSystem" FROM servers
        WHERE id IN (${Prisma.join(sftp.map(node => node.serverId!))}) ORDER BY id FOR SHARE`;
      const byId = new Map(servers.map(server => [server.id, server]));
      for (const node of sftp) {
        const server = byId.get(node.serverId!);
        const expected = node.server;
        if (!server || !expected || expected.operatingSystem !== server.operatingSystem ||
          (node.host == null && expected.host !== server.host) ||
          (node.port == null && expected.operatingSystem !== "WINDOWS" && expected.port !== server.port) ||
          (node.username == null && expected.username !== server.username)) {
          throw new NotFoundError(t("backend.shareLink.fileNotFound"));
        }
      }
    }
    const roots = await tx.$queryRaw<(StorageRoot & { id: string; teamId: string | null })[]>`
      SELECT id, "teamId", "basePath", driver::text, host, port, username, "serverId", "webdavConfigEncrypted"
      FROM "StorageNode" WHERE id IN (${Prisma.join([...bindings.keys()])}) ORDER BY id FOR SHARE`;
    if (roots.length !== bindings.size || roots.some(root => {
      const expected = bindings.get(root.id);
      return !expected || expected.teamId !== root.teamId || !sameStorageRoot(expected, root);
    })) throw new NotFoundError(t("backend.shareLink.fileNotFound"));
    if (entries.length) {
      const selected = entries.map(entry => Prisma.sql`(${entry.id}, ${entry.storageNodeId}, ${entry.relativePath}, ${entry.updatedAt}::timestamp)`);
      const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT id FROM file_entries WHERE NOT "isDeleted" AND (id, "storageNodeId", "relativePath", "updatedAt")
        IN (${Prisma.join(selected)}) ORDER BY id FOR SHARE`);
      if (locked.length !== entries.length) throw new NotFoundError(t("backend.shareLink.fileNotFound"));
    }
    return Promise.all(rows.map(({ data }) => tx.shareLink.create({ data })));
  });
}

type CreateShareInput = SharePolicy & {
  session: SessionPayload;
  storageNodeId: string;
  path: string;
  entryType?: "FILE" | "DIRECTORY";
  name?: string;
};

export async function createShareLink(input: CreateShareInput) {
  const node = await prisma.storageNode.findUnique({
    where: { id: input.storageNodeId, AND: storageNodeTeamWhere(input.session) },
    select: shareNodeSelect,
  });
  return createShareForNode(input, node);
}

async function createShareForNode(input: CreateShareInput, node: ShareNode | null, entry?: ShareEntryBinding) {
  await assertSharePolicy(input);
  const normalizedPath = normalizeSharePath(input.path);
  const access = await assertStorageAccess({ session: input.session, storageNodeId: input.storageNodeId, relativePath: normalizedPath, operation: "read" });
  if (!access.allowed) {
    // The reason is a code for programs ("no_access"); the share dialog showed it as the message.
    throw new ForbiddenError(storageAccessDeniedCopy(access.reason));
  }

  if (!node) throw new NotFoundError(t("backend.shareLink.fileNotFound"));

  const { token, data } = newShareRow({
    createdBy: input.session.userId,
    storageNodeId: input.storageNodeId,
    teamId: node.teamId,
    agentRootIdentity: shareRoot(node),
    path: normalizedPath,
    entryType: input.entryType,
    name: input.name,
    policy: input,
    passwordHash: input.password ? await hashSharePassword(input.password) : null,
  });
  const [share] = await insertShareRows(input.session, [{ token, data }], new Map([[input.storageNodeId, node]]), entry ? [entry] : []);
  if (data.entryType !== "DIRECTORY") return { share: withoutShareSecrets(share!), token };
  // A shared folder lists the files the index has below it, and a visit only refreshes the folder itself:
  // subfolders nobody had opened were missing from the share. They are indexed now, while the person who
  // can read the folder is creating the link (S3-P1-6) — bounded, and never a reason for the link to fail.
  const indexing = await indexShareDirectoryTree({ id: input.storageNodeId, driver: node.driver }, normalizedPath);
  return { share: withoutShareSecrets(share!), token, indexing };
}

/** Indexing a new folder share does up front: small, because it runs inside the request that creates the link. */
export const SHARE_DIRECTORY_INDEX_LIMITS: RecursiveIndexLimits = { maxDirectories: 300, maxDepth: 16, maxDurationMs: 20_000 };

/** What the caller is told about it: how far the indexing got, and whether the share's list may be partial. */
export type ShareDirectoryIndexing = Pick<RecursiveIndexResult, "directories" | "partial" | "errorCount" | "reasons">;

async function indexShareDirectoryTree(node: { id: string; driver: string }, path: string): Promise<ShareDirectoryIndexing> {
  try {
    const { directories, partial, errorCount, reasons } = await indexStorageTree({ node, relativePath: path, limits: SHARE_DIRECTORY_INDEX_LIMITS });
    return { directories, partial, errorCount, reasons };
  } catch {
    return { directories: 0, partial: true, errorCount: 1, reasons: ["errors"] };
  }
}

/**
 * One link per file, for several files selected in the drive, in the order
 * asked. All or none: a link made before a later file was refused would be
 * live with its token known to nobody.
 */
export async function createShareLinksFromFileEntries(input: SharePolicy & {
  session: SessionPayload;
  fileEntryIds: string[];
}) {
  const translate = await serviceT();
  await assertSharePolicy(input);
  const ids = [...new Set(input.fileEntryIds)];
  if (ids.length === 0) throw new ValidationError(translate("api.share.selectFileOrPath"));
  if (ids.length > SHARE_BATCH_MAX) throw new ValidationError(translate("api.share.tooManyFiles", { max: SHARE_BATCH_MAX }));

  // As for a single file: the node filter keeps another customer's entry from being shared by its id.
  const entries = await prisma.fileEntry.findMany({
    where: { id: { in: ids }, isDeleted: false, storageNode: storageNodeTeamWhere(input.session) },
    select: { id: true, name: true, updatedAt: true, relativePath: true, entryType: true, storageNodeId: true, storageNode: { select: shareNodeSelect } },
  });
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  if (byId.size !== ids.length) throw new NotFoundError(translate("backend.shareLink.fileNotFound"));

  const targets = ids.map((id) => {
    const entry = byId.get(id)!;
    return { entry, path: indexedSharePath(entry.relativePath) };
  });
  for (const target of targets) {
    const access = await assertStorageAccess({ session: input.session, storageNodeId: target.entry.storageNodeId, relativePath: target.path, operation: "read" });
    if (!access.allowed) throw new ForbiddenError(storageAccessDeniedCopy(access.reason));
  }

  // One password for the batch: one derivation (about 90 ms each).
  const passwordHash = input.password ? await hashSharePassword(input.password) : null;
  const rows = targets.map(({ entry, path }) => newShareRow({
    createdBy: input.session.userId,
    storageNodeId: entry.storageNodeId,
    teamId: entry.storageNode.teamId,
    agentRootIdentity: shareRoot(entry.storageNode),
    path,
    entryType: entry.entryType === "DIRECTORY" ? "DIRECTORY" : "FILE",
    name: entry.name,
    policy: input,
    passwordHash,
  }));
  const shares = await insertShareRows(input.session, rows, new Map(entries.map((entry) => [entry.storageNodeId, entry.storageNode])), entries);
  return shares.map((share, index) => ({ fileEntryId: ids[index]!, share: withoutShareSecrets(share), token: rows[index]!.token }));
}

export async function createShareLinkFromFileEntry(input: {
  session: SessionPayload;
  fileEntryId: string;
  name?: string;
  expiresInHours?: number;
  maxDownloads?: number | null;
  password?: string;
  permissionLevel?: "preview" | "download";
}) {
  const t = await serviceT();
  // Scope file entry by storage node team so guessing another team's fileEntryId cannot open a share.
  // Storage nodes are security roots (they carry credentials and user data), so
  // the pre-lookup uses the same quarantine assertStorageAccess enforces — a
  // null-team node is not visible to non-global actors.
  const entry = await prisma.fileEntry.findFirst({
    where: {
      id: input.fileEntryId,
      isDeleted: false,
      storageNode: storageNodeTeamWhere(input.session),
    },
    include: { storageNode: { select: shareNodeSelect } },
  });
  if (!entry) throw new NotFoundError(t("backend.shareLink.fileNotFound"));

  return createShareForNode({
    session: input.session,
    storageNodeId: entry.storageNodeId,
    path: indexedSharePath(entry.relativePath),
    entryType: entry.entryType === "DIRECTORY" ? "DIRECTORY" : "FILE",
    name: input.name ?? entry.name,
    expiresInHours: input.expiresInHours,
    maxDownloads: input.maxDownloads,
    password: input.password,
    permissionLevel: input.permissionLevel,
  }, entry.storageNode, entry);
}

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

/**
 * Column projection for share lists. Explicit select: `include` returned every
 * scalar column, leaking passwordHash (scrypt of a share password — offline
 * dictionary target) and tokenHash to any viewer holding share:read. Keep the
 * field list in sync with the /shares page UI.
 */
const SHARE_LINK_LIST_SELECT = {
  id: true,
  storageNodeId: true,
  path: true,
  entryType: true,
  name: true,
  expiresAt: true,
  revokedAt: true,
  accessCount: true,
  maxDownloads: true,
  permissionLevel: true,
  createdAt: true,
  updatedAt: true,
  createdBy: true,
  teamId: true,
  storageNode: { select: { id: true, name: true, driver: true } },
  creator: { select: { username: true, displayName: true } },
} as const;

type ShareListSession = { userId: string; roles: import("@/lib/auth/rbac").RoleKey[]; currentTeamId: string | null };

export const SHARE_LINK_STATUS_FILTERS = ["active", "expired", "revoked"] as const;
export type ShareLinkStatusFilter = (typeof SHARE_LINK_STATUS_FILTERS)[number];
export const SHARE_LINK_PAGE_SIZE = 50;
export const SHARE_LINK_MAX_PAGE_SIZE = 200;

export type ShareLinkListOptions = {
  status?: ShareLinkStatusFilter;
  /** Matches name, path or creator. */
  q?: string;
  page?: number;
  pageSize?: number;
};

function shareLinkFilterWhere(options: ShareLinkListOptions, now: Date) {
  const clauses: Record<string, unknown>[] = [];
  if (options.status === "active") clauses.push({ revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] });
  if (options.status === "expired") clauses.push({ revokedAt: null, expiresAt: { lte: now } });
  if (options.status === "revoked") clauses.push({ revokedAt: { not: null } });
  const q = options.q?.trim();
  if (q) {
    // % and _ are wildcards inside contains; escaped, a search for "100%" finds "100%" and not everything.
    const contains = { contains: escapeLikeLiteral(q), mode: "insensitive" as const };
    clauses.push({
      OR: [
        { name: contains },
        { path: contains },
        { creator: { username: contains } },
        { creator: { displayName: contains } },
      ],
    });
  }
  return clauses;
}

/**
 * One page of the share catalogue with its real total, newest first (id breaks
 * ties so pages never overlap). Every share — however old — stays reachable,
 * and status/search filters run in the database before paging.
 */
export async function listShareLinkPage(session: ShareListSession, options: ShareLinkListOptions = {}) {
  const pageSize = Math.min(Math.max(Math.trunc(options.pageSize ?? SHARE_LINK_PAGE_SIZE), 1), SHARE_LINK_MAX_PAGE_SIZE);
  const page = Math.max(Math.trunc(options.page ?? 1), 1);
  const clauses: Record<string, unknown>[] = [activeCustomerTeamWhere(session), ...shareLinkFilterWhere(options, new Date())];
  if (
    !sessionHasPermission(session, "share:manage")
    && typeof (prisma as { userStorageAccess?: { findMany?: unknown } }).userStorageAccess?.findMany === "function"
  ) {
    const readable = await getReadableStorageScope(session as TeamSession);
    if (readable) {
      const orRules: Record<string, unknown>[] = [
        ...(readable.nodesWithoutGrants.length > 0 ? [{ storageNodeId: { in: readable.nodesWithoutGrants } }] : []),
        ...readable.grantRules.map((rule) => {
          if (!rule.pathPrefix) return { storageNodeId: rule.storageNodeId };
          return {
            storageNodeId: rule.storageNodeId,
            OR: [
              { path: pathEquals(rule.pathPrefix, rule.caseInsensitive) },
              { path: pathStartsWith(`${rule.pathPrefix}/`, rule.caseInsensitive) },
            ],
          };
        }),
      ];
      clauses.push(orRules.length > 0 ? { OR: orRules } : { id: "__none__" });
    }
  }
  const where = { AND: clauses };
  const [total, shares] = await prisma.$transaction([
    prisma.shareLink.count({ where }),
    prisma.shareLink.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: SHARE_LINK_LIST_SELECT,
    }),
  ], { isolationLevel: "RepeatableRead" });
  // Whether each link has a password, for the edit dialog (S3-5): asked apart, so the page's select never
  // carries the hash itself.
  const protectedIds = shares.length
    ? new Set(((await prisma.shareLink.findMany({ where: { id: { in: shares.map((share) => share.id) }, passwordHash: { not: null } }, select: { id: true } })) ?? []).map((row) => row.id))
    : new Set<string>();
  return { shares: shares.map((share) => ({ ...share, hasPassword: protectedIds.has(share.id) })), total, page, pageSize };
}

export async function revokeShareLink(
  id: string,
  userId?: string,
  session?: Pick<SessionPayload, "userId" | "roles" | "currentTeamId"> | null,
) {
  // Team managers (share:manage) may revoke any share inside their team scope.
  // Non-managers must own the link (createdBy). shareLinkTeamWhere quarantines
  // null-team links to global managers so one tenant cannot revoke another
  // tenant's unassigned link (availability attack).
  const where: Record<string, unknown> = { id };
  if (session) {
    Object.assign(where, shareLinkTeamWhere(session));
    const canManageTeam = sessionHasPermission(session, "share:manage");
    if (!canManageTeam) {
      where.createdBy = userId ?? session.userId;
    }
  } else if (userId) {
    where.createdBy = userId;
  }
  const share = await prisma.shareLink.findFirst({ where, select: { id: true } });
  if (!share) throw new NotFoundError(t("backend.shareLink.notFoundOrUnauthorized"));
  return prisma.shareLink.update({ where: { id: share.id }, data: { revokedAt: new Date() }, select: { id: true, revokedAt: true } });
}
type ShareManageSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

/**
 * The share links the caller may change: those of the customer in view (an archived customer's stay as they
 * are), and only their own unless they hold share:manage — the rule of revokeShareLink.
 */
function manageableShareWhere(session: ShareManageSession): Prisma.ShareLinkWhereInput {
  return {
    AND: [
      activeCustomerTeamWhere(session) as Prisma.ShareLinkWhereInput,
      sessionHasPermission(session, "share:manage") ? {} : { createdBy: session.userId },
    ],
  };
}

/** Still serving: not revoked and not past its expiry. */
function liveShareWhere(now: Date): Prisma.ShareLinkWhereInput {
  return { revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
}

/** Revoked, or past its expiry: a record that only remains for the list (S3-5). */
function inactiveShareWhere(now: Date, scope: InactiveShareScope = "inactive"): Prisma.ShareLinkWhereInput {
  if (scope === "revoked") return { revokedAt: { not: null } };
  if (scope === "expired") return { revokedAt: null, expiresAt: { lte: now } };
  return { OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }] };
}

export type ShareLinkUpdate = {
  /** Hours from now; null: never expires. */
  expiresInHours?: number | null;
  /** null: no limit. */
  maxDownloads?: number | null;
  /** A new password; null removes it. Either ends the unlocks made with the old one. */
  password?: string | null;
  /** The name the list and the share page show; null or blank: the file's own name. */
  name?: string | null;
};

/**
 * Change an active link's expiry, download limit, password or name (S3-5): the only way to change one used to
 * be to revoke it and send a new link. A preview-only link keeps having no password and no download limit,
 * and a revoked or expired one is not brought back to life here.
 */
export async function updateShareLink(id: string, session: ShareManageSession, patch: ShareLinkUpdate) {
  const now = new Date();
  const share = await prisma.shareLink.findFirst({
    where: { AND: [{ id }, manageableShareWhere(session)] },
    select: { id: true, revokedAt: true, expiresAt: true, permissionLevel: true, name: true, path: true },
  });
  if (!share) throw new NotFoundError(t("backend.shareLink.notFoundOrUnauthorized"));
  if (share.revokedAt || (share.expiresAt && share.expiresAt.getTime() <= now.getTime())) {
    throw new ValidationError(apiCopy("apiCopy.share.editInactive"));
  }
  if (typeof patch.password === "string" && !patch.password.trim()) throw new ValidationError(t("backend.shareLink.passwordRequired"));
  if (share.permissionLevel === "preview" && (typeof patch.password === "string" || (patch.maxDownloads ?? null) !== null)) {
    throw new ValidationError((await serviceT())("api.share.previewPolicyConflict"));
  }
  const data: Prisma.ShareLinkUpdateManyMutationInput = {};
  if (patch.expiresInHours !== undefined) {
    data.expiresAt = patch.expiresInHours === null ? null : new Date(now.getTime() + patch.expiresInHours * 60 * 60 * 1000);
  }
  if (patch.maxDownloads !== undefined) data.maxDownloads = patch.maxDownloads;
  if (patch.password !== undefined) data.passwordHash = patch.password === null ? null : await hashSharePassword(patch.password);
  if (patch.name !== undefined) data.name = patch.name?.trim() || share.path.split("/").filter(Boolean).pop() || share.path;
  // Written only while the link is still live: a revocation or an expiry that came first stands.
  const claimed = await prisma.shareLink.updateMany({ where: { AND: [{ id: share.id }, liveShareWhere(new Date())] }, data });
  if (claimed.count === 0) throw new ConflictError(apiCopy("apiCopy.share.editInactive"));
  const updated = await prisma.shareLink.findUniqueOrThrow({ where: { id: share.id }, select: { ...SHARE_LINK_LIST_SELECT, passwordHash: true } });
  const { passwordHash, ...safe } = updated;
  return { ...safe, hasPassword: Boolean(passwordHash) };
}

/**
 * Remove the record of a revoked or expired link, with its access log (S3-5). Revoked and expired links
 * could only pile up in the list. An active link is revoked first: its token may still be in use.
 */
export async function deleteShareLink(id: string, session: ShareManageSession) {
  const removed = await prisma.shareLink.deleteMany({
    where: { AND: [{ id }, manageableShareWhere(session), inactiveShareWhere(new Date())] },
  });
  if (removed.count > 0) return { id, deleted: true as const };
  const exists = await prisma.shareLink.findFirst({ where: { AND: [{ id }, manageableShareWhere(session)] }, select: { id: true } });
  if (exists) throw new ValidationError(apiCopy("apiCopy.share.deleteActive"));
  throw new NotFoundError(t("backend.shareLink.notFoundOrUnauthorized"));
}

/** How many links one clean-up removes per statement. */
const SHARE_PURGE_BATCH = 500;

type PurgeConsent = { revision: string; allCustomers: boolean };
const purgeChanged = () => new ConflictError(pageT("sharesPage.purge.changed", currentCopyLocale() ?? "en"));

async function inspectPurge(tx: Prisma.TransactionClient, session: ShareManageSession, scope: InactiveShareScope, now: Date, consent?: PurgeConsent) {
  const where = { AND: [manageableShareWhere(session), inactiveShareWhere(now, scope)] };
  const allCustomers = seesAllCustomers(session);
  const teamId = session.currentTeamId;
  const hash = createHash("sha256");
  const add = (...fields: (string | boolean | null)[]) => hash.update(JSON.stringify(fields) + "\n");
  add(scope, session.userId, teamId, allCustomers);
  let links = 0, logs = 0;
  const owners = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const rows = await tx.shareAccessLog.findMany({ where: { shareLink: where, ...(after && { id: { gt: after } }) },
      select: { id: true, shareLinkId: true }, orderBy: { id: "asc" }, take: SHARE_PURGE_BATCH });
    for (const row of rows) add("log", row.id, row.shareLinkId);
    logs += rows.length;
    if (rows.length < SHARE_PURGE_BATCH) break;
    after = rows.at(-1)!.id;
  }
  after = undefined;
  for (;;) {
    const rows: { id: string; teamId: string | null }[] = await tx.shareLink.findMany({ where: { AND: [where, ...(after ? [{ id: { gt: after } }] : [])] },
      select: { id: true, teamId: true }, orderBy: { id: "asc" }, take: SHARE_PURGE_BATCH });
    const groups = new Map<string | null, string[]>();
    for (const row of rows) {
      add("link", row.id, row.teamId);
      if (row.teamId !== null) owners.add(row.teamId);
      if (!groups.has(row.teamId)) groups.set(row.teamId, []);
      groups.get(row.teamId)!.push(row.id);
    }
    links += rows.length;
    // All changes, including the audit, roll back if even the last row differs from the preview.
    if (consent && rows.length) {
      const removed = await tx.shareLink.deleteMany({ where: { AND: [where, { id: { in: rows.map(row => row.id) } }] } });
      if (removed.count !== rows.length) throw purgeChanged();
      for (const [owner, ids] of groups) await writeAuditLog({ actorType: "USER", actorId: session.userId, teamId: owner,
        action: "share-link.purge", detail: { scope, allCustomers, deleted: ids.length, shareIds: ids.slice(0, 16) } }, tx);
    }
    if (rows.length < SHARE_PURGE_BATCH) break;
    after = rows.at(-1)!.id;
  }
  const revision = hash.digest("hex");
  if (consent && (revision !== consent.revision || (allCustomers && !consent.allCustomers))) throw purgeChanged();
  const team = teamId ? await tx.team.findFirst({ where: { id: teamId, deletedAt: null }, select: { name: true } }) : null;
  return { links, logs, customers: owners.size, teamId, teamName: team?.name ?? null, allCustomers, revision };
}

export function previewInactiveSharePurge(session: ShareManageSession, scope: InactiveShareScope) {
  return prisma.$transaction(tx => inspectPurge(tx, session, scope, new Date()), { isolationLevel: "RepeatableRead", timeout: 30_000 });
}

export async function purgeInactiveShareLinks(session: ShareManageSession, scope: InactiveShareScope, consent?: PurgeConsent) {
  if (!consent || !/^[a-f0-9]{64}$/.test(consent.revision) || (seesAllCustomers(session) && !consent.allCustomers)) throw purgeChanged();
  try {
    const result = await prisma.$transaction(tx => inspectPurge(tx, session, scope, new Date(), consent), { isolationLevel: "Serializable", timeout: 30_000 });
    return { deleted: result.links, scope };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") throw purgeChanged();
    throw error;
  }
}

type TicketGrant = {
  /** The share an unlock ticket names (readShareDownloadTicket). */
  authorizedShareId?: string | null;
  /**
   * The fingerprint of the password the ticket was issued for. Given (null for an older ticket), a protected
   * share accepts the ticket only for its current password: changing the password (S3-5) ends every unlock.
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
     * The caller serves the file inline only, as a preview-only link allows (S3-4): such a link is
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

type DirectoryShareForList = {
  id?: string;
  entryType: string;
  path: string;
  storageNodeId: string;
  agentRootIdentity?: string | null;
  storageNode?: ({ basePath?: string; driver?: string } & Partial<StorageSshCredentialNode>) | null;
  locked?: boolean;
  hasPassword?: boolean;
};

function assertUnlockedDirectoryShare(share: DirectoryShareForList): asserts share is DirectoryShareForList & {
  locked?: false;
  storageNodeId: string;
} {
  if (share.locked || (share.hasPassword && share.path === "")) {
    throw new ForbiddenError(t("backend.shareLink.passwordRequired"));
  }
  if (!share.storageNodeId) {
    throw new ValidationError(t("backend.shareLink.invalidSharePath"));
  }
}

async function refreshShareDirectoryIndex(share: DirectoryShareForList) {
  assertUnlockedDirectoryShare(share);
  if (share.entryType !== "DIRECTORY") return;
  if (share.storageNode?.driver === "LOCAL") {
    // The file manager's own directory sync, so a LOCAL folder's index has one writer. The rescan kept here gave a
    // file of unknown type "application/octet-stream" where that sync stores none: a view of the share page and
    // one of the file manager each rewrote the row, moving its modified time (WebDAV Last-Modified and ETag)
    // with nothing changed. It also read every row below the folder on each visit to find the folder's own
    // children. A folder that cannot be read leaves the index as it is.
    if (share.storageNode.basePath) {
      await syncLocalDirectoryEntries({
        node: { id: share.storageNodeId, driver: "LOCAL", basePath: share.storageNode.basePath },
        relativePath: share.path,
      });
    }
    return;
  }
  if (!["WEBDAV", "AGENT", "SFTP"].includes(share.storageNode?.driver ?? "")) return;
  const node = await prisma.storageNode.findUnique({
    where: { id: share.storageNodeId, ...activeDirectoryShare(share) },
    include: SHARE_STORAGE_NODE_INCLUDE.storageNode.include,
  });
  if (!node) throw new NotFoundError(t("backend.shareLink.notFoundOrRevoked"));
  if (node.driver === "SFTP") {
    await syncSftpDirectoryEntries({ node, remotePath: share.path, recursive: false, maxDepth: 1 });
  } else if (node.driver === "WEBDAV" || node.driver === "AGENT") {
    const { syncWebDavDirectoryEntries } = await import("@/lib/storage/webdav-sync");
    const result = await syncWebDavDirectoryEntries({ node: { ...node, expectedRoot: share.agentRootIdentity ?? undefined }, relativePath: share.path });
    if (result.errors.length) throw new ValidationError(result.errors[0]);
  }
}

function activeDirectoryShare(share: DirectoryShareForList) {
  return {
    ...(share.id ? { shareLinks: { some: { id: share.id, path: share.path, revokedAt: null } } } : {}),
    ...(share.agentRootIdentity ? { agentFileShare: { rootIdentity: share.agentRootIdentity } } : {}),
  };
}

export async function listShareDirectoryFiles(share: DirectoryShareForList) {
  assertUnlockedDirectoryShare(share);
  if (share.entryType !== "DIRECTORY") return [];
  await refreshShareDirectoryIndex(share);
  const prefix = share.path.replace(/^\/+|\/+$/g, "");
  const insensitive = share.storageNode?.driver && shareIgnoresCase({ ...share.storageNode, driver: share.storageNode.driver });
  // Filter before the landing page limit. Legacy active children of a recycled directory stay hidden.
  return prisma.$queryRaw<Array<{ id: string; name: string; relativePath: string; size: bigint | null; mimeType: string | null; updatedAt: Date }>>(Prisma.sql`
    SELECT e.id, e.name, e."relativePath", e.size, e."mimeType", e."updatedAt" FROM file_entries e
    WHERE e."storageNodeId" = ${share.storageNodeId} AND e."entryType" = 'FILE' AND NOT e."isDeleted"
      AND ${insensitive
        ? Prisma.sql`(lower(e."relativePath") = ${prefix.toLowerCase()} OR starts_with(lower(e."relativePath"), ${prefix.toLowerCase() + "/"}))`
        : Prisma.sql`(e."relativePath" = ${prefix} OR starts_with(e."relativePath", ${prefix + "/"}))`}
      AND ${noRecycledAncestorSql}
      AND ${insensitive ? Prisma.sql`lower(e."relativePath")` : Prisma.sql`e."relativePath"`} !~ ${storageStagingPathRegex}
      ${insensitive ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM file_entries bin WHERE bin."storageNodeId" = e."storageNodeId" AND bin."isDeleted"
        AND (lower(e."relativePath") = lower(bin."relativePath") OR starts_with(lower(e."relativePath"), lower(bin."relativePath") || '/')))` : Prisma.empty}
      ${share.id ? Prisma.sql`AND EXISTS (SELECT 1 FROM share_links s WHERE s.id = ${share.id}
        AND s."storageNodeId" = e."storageNodeId" AND s.path = ${share.path} AND s."revokedAt" IS NULL
        AND (s."expiresAt" IS NULL OR s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')))` : Prisma.empty}
      ${share.agentRootIdentity ? Prisma.sql`AND EXISTS (SELECT 1 FROM agent_file_shares a
        WHERE a."storageNodeId" = e."storageNodeId" AND a."rootIdentity" = ${share.agentRootIdentity})` : Prisma.empty}
    ORDER BY e."relativePath" LIMIT ${SHARE_DIRECTORY_LIST_LIMIT + 1}
  `);
}

/** Files a directory share lists; the page shows a notice beyond this many. */
export const SHARE_DIRECTORY_LIST_LIMIT = 1000;

export async function listShareAccessLogs(
  shareLinkId: string,
  session: { userId: string; roles: import("@/lib/auth/rbac").RoleKey[]; currentTeamId: string | null },
  take = 100,
) {
  const share = await prisma.shareLink.findFirst({
    where: { id: shareLinkId, ...activeCustomerTeamWhere(session) },
    select: { id: true, createdBy: true },
  });
  if (!share) throw new NotFoundError(t("backend.shareLink.notFound"));
  const { sessionHasPermission } = await import("@/lib/auth/authorization");
  if (share.createdBy !== session.userId && !sessionHasPermission(session, "share:manage")) {
    throw new ForbiddenError(t("backend.shareLink.missingLogPermission"));
  }
  return prisma.shareAccessLog.findMany({
    where: { shareLinkId, shareLink: activeCustomerTeamWhere(session) },
    orderBy: { accessedAt: "desc" },
    take,
  });
}

export type ShareAccessReportAction = "all" | "view" | "download" | "password_attempt";

export async function getShareAccessReport(input: {
  session: Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;
  days?: number;
  action?: ShareAccessReportAction;
  take?: number;
}) {
  const days = Math.min(Math.max(input.days ?? 30, 1), 365);
  const take = Math.min(Math.max(input.take ?? 100, 1), 500);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const action = input.action ?? "all";
  const where = {
    accessedAt: { gte: since },
    ...(action === "all" ? {} : { action }),
    shareLink: activeCustomerTeamWhere(input.session),
  };
  const [logs, grouped, uniqueIpGroups] = await Promise.all([
    prisma.shareAccessLog.findMany({
      where,
      orderBy: { accessedAt: "desc" },
      take,
      select: {
        id: true, action: true, ip: true, userAgent: true, accessedAt: true,
        shareLink: { select: { id: true, name: true, path: true, permissionLevel: true, revokedAt: true } },
      },
    }),
    prisma.shareAccessLog.groupBy({
      by: ["shareLinkId", "action"], where, _count: { _all: true }, orderBy: { _count: { shareLinkId: "desc" } },
    }),
    prisma.shareAccessLog.groupBy({
      by: ["ip"],
      where: { ...where, ip: { not: null } },
    }),
  ]);
  const shareIds = Array.from(new Set(grouped.map((row) => row.shareLinkId)));
  const shares = shareIds.length > 0 ? await prisma.shareLink.findMany({
    where: { id: { in: shareIds }, ...activeCustomerTeamWhere(input.session) },
    select: { id: true, name: true, path: true, permissionLevel: true, revokedAt: true },
  }) : [];
  const shareMap = new Map(shares.map((share) => [share.id, share]));
  const byShareMap = new Map<string, { shareId: string; name: string; path: string; permissionLevel: string; revoked: boolean; view: number; download: number; passwordAttempt: number; total: number }>();
  const totals = { total: 0, view: 0, download: 0, passwordAttempt: 0, uniqueIps: uniqueIpGroups.length };
  for (const row of grouped) {
    const count = row._count._all;
    const share = shareMap.get(row.shareLinkId);
    const current = byShareMap.get(row.shareLinkId) ?? {
      shareId: row.shareLinkId, name: share?.name ?? share?.path ?? row.shareLinkId, path: share?.path ?? "", permissionLevel: share?.permissionLevel ?? "download", revoked: Boolean(share?.revokedAt),
      view: 0, download: 0, passwordAttempt: 0, total: 0,
    };
    current.total += count;
    totals.total += count;
    if (row.action === "view") { current.view += count; totals.view += count; }
    else if (row.action === "download") { current.download += count; totals.download += count; }
    else if (row.action === "password_attempt") { current.passwordAttempt += count; totals.passwordAttempt += count; }
    byShareMap.set(row.shareLinkId, current);
  }
  return {
    range: { days, since: since.toISOString(), until: new Date().toISOString(), action },
    totals,
    byShare: Array.from(byShareMap.values()).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)).slice(0, 100),
    logs: logs.map((log) => ({ ...log, accessedAt: log.accessedAt.toISOString(), share: log.shareLink })),
  };
}
