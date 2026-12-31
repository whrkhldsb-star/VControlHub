import { Prisma } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { PERMISSIONS } from "@/lib/auth/rbac";
import type { SessionPayload } from "@/lib/auth/session";
import { lockLiveCustomer, activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import type { readDownloadForShare } from "@/lib/downloads/service";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import { prismaErrorCode } from "@/lib/errors/adapters";
import { serviceT } from "@/lib/i18n/service-locale";
import { t } from "@/lib/i18n/service-translations";
import {
  assertStorageAccess,
  indexStorageTree,
  normalizeStorageRelativePath,
  sameStorageRoot,
  storageAccessDeniedCopy,
  storageRootSelect,
  type RecursiveIndexLimits,
  type RecursiveIndexResult,
  type StorageRoot,
} from "@/lib/storage";
import { findStorageDriverCapabilities } from "@/lib/storage/client";
import { withAccountTransaction } from "@/lib/user/admin-invariant";
import { hashSharePassword, hashShareToken, withoutShareSecrets } from "./credentials";
import { SHARE_BATCH_MAX } from "./policy";
import { shareRoot } from "./storage-target";
import { shareReceiptIds } from "./creation-receipt";

export { getShareAccessReport, listShareAccessLogs, type ShareAccessReportAction } from "./access-logs";
export { hashSharePassword, hashShareToken, verifySharePassword } from "./credentials";
export {
  SHARE_LINK_MAX_PAGE_SIZE,
  SHARE_LINK_PAGE_SIZE,
  SHARE_LINK_STATUS_FILTERS,
  deleteShareLink,
  listShareLinkPage,
  previewInactiveSharePurge,
  purgeInactiveShareLinks,
  revokeShareLink,
  updateShareLink,
  type ShareLinkListOptions,
  type ShareLinkStatusFilter,
  type ShareLinkUpdate,
} from "./management";
export {
  SHARE_DIRECTORY_LIST_LIMIT,
  assertShareStillAt,
  assertShareTargetNotDeleted,
  listShareDirectoryFiles,
  shareIgnoresCase,
} from "./storage-target";
export {
  authorizeShareDownload,
  peekShareToken,
  recordShareDownload,
  releaseShareQuotaClaim,
  resolveShareToken,
} from "./token-access";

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

type SharePolicy = {
  requestId?: string;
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

const shareNodeSelect = { ...storageRootSelect, teamId: true, server: { select: { host: true, port: true, username: true, operatingSystem: true } }, agentFileShare: { select: { rootIdentity: true } } } as const;

/** The row of a new share and the token that opens it; only the token's hash is stored. */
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

type ShareEntryBinding = { id: string; storageNodeId: string; relativePath: string; updatedAt: Date };
type ShareNode = Prisma.StorageNodeGetPayload<{ select: typeof shareNodeSelect }>;

/** Hold the authorized roots until insert commits. A concurrent rebind either revokes these links or wins first. */
async function insertShareRows(session: SessionPayload, rows: ReturnType<typeof newShareRow>[], bindings: Map<string, ShareNode>, entries: ShareEntryBinding[], requestId?: string) {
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
    const sftp = [...bindings.values()].filter(node => findStorageDriverCapabilities(node.driver)?.serverBinding === "ssh" && node.serverId);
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
    if (!requestId) return Promise.all(rows.map(({ data }) => tx.shareLink.create({ data })));
    const ids = shareReceiptIds(session, requestId);
    const duplicate = () => new ConflictError(t("apiShareToken.alreadyCreated"), { shareRequestId: requestId });
    // Even if part of a batch was purged, its remaining records still identify the request.
    if (await tx.shareLink.findFirst({ where: { id: { in: ids } }, select: { id: true } })) throw duplicate();
    try {
      return await Promise.all(rows.map(({ data }, index) => tx.shareLink.create({ data: { ...data, id: ids[index]! } })));
    } catch (error) {
      // A concurrent retry can see the same empty snapshot. Its inserts must roll back together.
      if (prismaErrorCode(error) === "P2002") throw duplicate();
      throw error;
    }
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
    where: { id: input.storageNodeId, AND: activeCustomerTeamWhere(input.session) },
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
  const [share] = await insertShareRows(input.session, [{ token, data }], new Map([[input.storageNodeId, node]]), entry ? [entry] : [], input.requestId);
  if (data.entryType !== "DIRECTORY") return { share: withoutShareSecrets(share!), token };
  // A shared folder lists the files the index has below it, and a visit only refreshes the folder itself:
  // subfolders nobody had opened were missing from the share. They are indexed now, while the person who
  // can read the folder is creating the link — bounded, and never a reason for the link to fail.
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
    where: { id: { in: ids }, isDeleted: false, storageNode: activeCustomerTeamWhere(input.session) },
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
  const shares = await insertShareRows(input.session, rows, new Map(entries.map((entry) => [entry.storageNodeId, entry.storageNode])), entries, input.requestId);
  return shares.map((share, index) => ({ fileEntryId: ids[index]!, share: withoutShareSecrets(share), token: rows[index]!.token }));
}

export async function createShareLinkFromFileEntry(input: SharePolicy & {
  session: SessionPayload;
  name?: string;
} & ({ fileEntryId: string } | { downloadTarget: Awaited<ReturnType<typeof readDownloadForShare>> })) {
  const t = await serviceT();
  // Scope file entry by storage node team so guessing another team's fileEntryId cannot open a share.
  // Storage nodes are security roots (they carry credentials and user data), so
  // the pre-lookup uses the same quarantine assertStorageAccess enforces — a
  // null-team node is not visible to non-global actors.
  const entry = await prisma.fileEntry.findFirst({
    where: {
      ...("downloadTarget" in input ? input.downloadTarget : { id: input.fileEntryId }),
      isDeleted: false,
      storageNode: activeCustomerTeamWhere(input.session),
    },
    include: { storageNode: { select: shareNodeSelect } },
  });
  if (!entry) throw new NotFoundError(t("backend.shareLink.fileNotFound"));

  return createShareForNode({
    session: input.session,
    requestId: input.requestId,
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
