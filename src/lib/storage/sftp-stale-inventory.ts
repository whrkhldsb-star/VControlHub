import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import { sshBoundDrivers, storageDirectoryListing } from "./drivers/capabilities";
/**
 * SFTP 远端索引定期校验 (stale inventory).
 *
 * 跟 `sftp-sync.ts` 的 `syncSftpDirectoryEntries` 区别: 本模块是
 * **read-only** 远端扫描 + diff 出 DB 端的 stale 条目 + 移除其索引行
 * (不进回收站: 回收站只留给 Hub 内发起的删除)。
 * 不创建新条目, 不更新既有条目 (size / mtime 等)。
 *
 * 设计目标: 检测 "Hub 外被删除的 SFTP 文件仍保持 active" 这类残留,
 * 周期性给一个干净基线, 让 media stream / 分享链接 / 公开目录的
 * stale 引用减少。
 *
 * 复用 `sftp-sync.ts` 的 SSH 凭据解析 + `listRemoteDirectory` + 目录超时
 * 工具函数, 跟现有同步行为兼容, 失败模式 (凭据错 / 网络断) 一致。
 */
import { removeMissingIndexRows, type ReconcileRow } from "@/lib/storage/sync-reconcile";
import { escapeLikeLiteral } from "@/lib/db/like-pattern";
import { Prisma } from "@prisma/client";

import type { SessionPayload } from "@/lib/auth/session";
import { liveCustomerRowsWhere, teamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { listRemoteDirectory, type SftpListEntry } from "@/lib/ssh/client";
import { normalizeRemotePath } from "@/lib/storage/remote-path";
import { resolveStorageSshCredentials } from "@/lib/storage/ssh-credentials";
import { getSftpSyncDirectoryTimeoutMs } from "@/lib/settings/runtime";
import {
  computeDirectoryRelativePath,
  computeRelativePath,
  withDirectoryTimeout,
} from "@/lib/storage/sftp-walk-utils";
import { SSH_KEY_CREDENTIAL_SELECT } from "@/lib/ssh/ssh-key-crypto";

const logger = createLogger("sftp-stale-inventory");
const DB_ENTRY_PAGE_SIZE = 2_000;

type TeamSession = Pick<SessionPayload, "userId" | "roles" | "currentTeamId">;

const SFTP_STALE_INVENTORY_NODE_SELECT = {
  id: true,
  name: true,
  driver: true,
  basePath: true,
  host: true,
  port: true,
  username: true,
  teamId: true,
  hostKeySha256: true,
  healthStatus: true,
  lastHealthError: true,
  server: {
    select: {
      id: true,
      teamId: true,
      // Customer-host pinning and the Agent job binding (see resolveStorageSshCredentials).
      origin: true,
      agentTokenHash: true,
      host: true,
      port: true,
      username: true,
      connectionType: true,
      managementMode: true,
      operatingSystem: true,
      password: true,
      hostKeySha256: true,
      sshKey: { select: SSH_KEY_CREDENTIAL_SELECT },
    },
  },
} as const;

type SftpSyncNode = Prisma.StorageNodeGetPayload<{
  select: {
    id: true;
    name: true;
    driver: true;
    basePath: true;
    host: true;
    port: true;
    username: true;
    teamId: true;
    hostKeySha256: true;
    server: {
      select: {
        id: true;
        teamId: true;
        origin: true;
        agentTokenHash: true;
        host: true;
        port: true;
        username: true;
        connectionType: true;
        managementMode: true;
        operatingSystem: true;
        password: true;
        hostKeySha256: true;
        sshKey: { select: typeof SSH_KEY_CREDENTIAL_SELECT };
      };
    };
  };
}>;

export interface SftpStaleInventoryResult {
  nodeId: string;
  nodeName: string;
  basePath: string;
  scanned: number;
  stale: number;
  errors: string[];
  durationMs: number;
  /** dryRun 模式下为 true, 没真正改 DB; 调用方可借此审计 */
  dryRun: boolean;
}

/**
 * 周期性扫描单个 SFTP 节点的远端索引, 标记 stale 条目。
 *
 * 行为保证 (跟 `sftp-sync.ts` 对齐):
 * - 凭据不可用 → 返 stale=0 + 1 条 error, 不 throw
 * - 单个目录超时 → 跳过该目录, 继续其它目录
 * - maxDepth 限制递归深度, 防止超深目录爆栈
 * - dryRun=true 时只 diff, 不写 DB
 *
 * 不 throw, 全部错误塞到 result.errors, 让 worker 能 completeJob 落档。
 */
export async function detectAndPruneSftpStaleInventory(input: {
  node: SftpSyncNode;
  maxDepth?: number;
  directoryTimeoutMs?: number;
  dryRun?: boolean;
}): Promise<SftpStaleInventoryResult> {
  const startedAt = Date.now();
  const { node } = input;
  const maxDepth = input.maxDepth ?? 5;
  const dryRun = input.dryRun ?? false;
  const result: Omit<SftpStaleInventoryResult, "durationMs"> = {
    nodeId: node.id,
    nodeName: node.name,
    basePath: node.basePath,
    scanned: 0,
    stale: 0,
    errors: [],
    dryRun,
  };

  if (storageDirectoryListing(node.driver) !== "sftp") {
    result.errors.push(`Node ${node.name} is not SFTP type; skipped`);
    return { ...result, durationMs: Date.now() - startedAt };
  }

  let credentials: ReturnType<typeof resolveStorageSshCredentials>;
  try {
    credentials = resolveStorageSshCredentials(node);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    result.errors.push(`Connection credentials unavailable: ${msg}`);
    return { ...result, durationMs: Date.now() - startedAt };
  }

  const basePath = normalizeRemotePath(node.basePath);
  const directoryTimeoutMs =
    input.directoryTimeoutMs !== undefined
      ? Math.max(1, input.directoryTimeoutMs)
      : await getSftpSyncDirectoryTimeoutMs();

  const caseInsensitive = Boolean(credentials.windowsOpenSsh) || isCaseInsensitiveStorageNode(node);
  const keyOf = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const expectedRelativePaths = new Set<string>();
  const visitedDirs = new Set<string>();
  // Relative paths of directories whose listing completed successfully.
  // Empty string = node basePath. Only direct children of these dirs may be
  // treated as authoritative absence (avoids maxDepth / timeout false prunes).
  const listedDirRelatives = new Set<string>();

  async function walkDirectory(
    dirPath: string,
    currentDepth: number,
  ): Promise<void> {
    if (visitedDirs.has(dirPath)) return;
    visitedDirs.add(dirPath);

    let entries: SftpListEntry[];
    try {
      entries = await withDirectoryTimeout(
        listRemoteDirectory({
          ...credentials,
          remotePath: dirPath,
          // What is missing from this list gets marked deleted, so an Agent listing cut at 10,000 must fail.
          requireComplete: true,
        }),
        dirPath,
        directoryTimeoutMs,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      result.errors.push(`Scanning ${dirPath} failed: ${msg}`);
      return;
    }

    const dirRelative = computeDirectoryRelativePath(basePath, dirPath) ?? "";
    listedDirRelatives.add(keyOf(dirRelative));

    for (const entry of entries) {
      if (entry.type === "other") continue;
      const relative = computeRelativePath(basePath, dirPath, entry.name);
      if (!relative) {
        result.errors.push(
          `Skipped entry outside basePath: ${dirPath}/${entry.name}`,
        );
        continue;
      }
      expectedRelativePaths.add(keyOf(relative));
      result.scanned += 1;
      if (entry.type === "directory" && currentDepth < maxDepth) {
        const subDir = `${dirPath.replace(/\/+$/, "")}/${entry.name}`;
        await walkDirectory(subDir, currentDepth + 1);
      }
    }
  }

  const listingStartedAt = new Date();
  await walkDirectory(basePath, 0);

  // 跟 DB 端 diff: 找本节点下 isDeleted=false 但不在 expectedRelativePaths 的条目
  const baseRelative = computeDirectoryRelativePath(basePath, basePath) ?? "";
  try {
    // Only prune direct children of directories we successfully listed.
    // Paths under unvisited subtrees (maxDepth boundary, list timeout/failure)
    // are not authoritative absences — leave them active.
    const stale: ReconcileRow[] = [];
    let cursorId: string | undefined;
    for (;;) {
      const dbEntries = await prisma.fileEntry.findMany({
        where: {
          storageNodeId: node.id,
          isDeleted: false,
          // A row written after the listing began (upload, overwrite, move
          // into place) is not something the listing could have seen.
          updatedAt: { lt: listingStartedAt },
          ...(baseRelative
            ? { relativePath: { startsWith: escapeLikeLiteral(`${baseRelative}/`), ...(caseInsensitive ? { mode: "insensitive" as const } : {}) } }
            : {}),
        },
        select: { id: true, relativePath: true, entryType: true, updatedAt: true },
        orderBy: { id: "asc" },
        take: DB_ENTRY_PAGE_SIZE,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      });
      for (const dbEntry of dbEntries) {
        if (expectedRelativePaths.has(keyOf(dbEntry.relativePath))) continue;

        const segments = dbEntry.relativePath.split("/");
        const parentRelative =
          segments.length > 1 ? segments.slice(0, -1).join("/") : "";
        // Parent must have been listed successfully (not merely observed as a name).
        if (!listedDirRelatives.has(keyOf(parentRelative))) continue;

        // Direct child of a listed dir and missing from that listing → stale.
        stale.push(dbEntry);
      }
      if (dbEntries.length < DB_ENTRY_PAGE_SIZE) break;
      cursorId = dbEntries[dbEntries.length - 1]!.id;
    }

    result.stale = stale.length;

    if (stale.length > 0 && !dryRun) {
      // A file removed on the remote was never deleted in the hub: its index row is removed, not sent to
      // the recycle bin. Re-checked at write time: a row rewritten while we compared is live.
      const { deleted: prunedCount } = await removeMissingIndexRows({
        storageNodeId: node.id, stale, listedAt: listingStartedAt, caseInsensitive,
      });
      logger.info("Pruned stale SFTP inventory", {
        nodeId: node.id,
        nodeName: node.name,
        stale: prunedCount,
        scanned: result.scanned,
        dryRun,
      });
    } else if (stale.length > 0) {
      logger.info("Dry-run detected stale SFTP inventory", {
        nodeId: node.id,
        nodeName: node.name,
        stale: stale.length,
        scanned: result.scanned,
      });
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    result.errors.push(`DB diff failed: ${msg}`);
  }

  return { ...result, durationMs: Date.now() - startedAt };
}

/**
 * 列出 SFTP 节点（给 worker 周期调用 + API 手动触发）。
 *
 * - 无 session：系统 worker / 已信任边界，跨租户全量（仅 driver 过滤）。
 * - 有 session：叠加 teamWhere，避免 storage_manager 触发跨团队扫描/凭据使用。
 *
 * 注：healthStatus=UNHEALTHY 的过滤在 job scanOneNode 里做，这里仍返回全量候选。
 */
export async function listSftpNodesForStaleInventory(
  session?: TeamSession | null,
  /** Only these nodes (a scoped sweep). */
  nodeIds?: string[],
) {
  // Every node, read in pages: the first 500 by name used to be all a sweep
  // ever saw, and a node past them was never scanned.
  const PAGE = 500;
  const where = {
    driver: { in: sshBoundDrivers },
    ...(nodeIds ? { id: { in: nodeIds } } : {}),
    ...liveCustomerRowsWhere(),
    ...(session ? teamWhere(session) : {}),
  };
  const nodes = [];
  let cursor: { id: string } | undefined;
  do {
    const page = await prisma.storageNode.findMany({
      where,
      take: PAGE,
      select: SFTP_STALE_INVENTORY_NODE_SELECT,
      orderBy: [{ name: "asc" }, { id: "asc" }],
      ...(cursor ? { cursor, skip: 1 } : {}),
    });
    nodes.push(...page);
    cursor = page.length === PAGE ? { id: page[page.length - 1]!.id } : undefined;
  } while (cursor);
  return nodes;
}

/**
 * 按 id 取单个 SFTP 节点。提供 session 时走 teamWhere，用于用户触发 API 的存在性/可见性检查。
 */
export async function findSftpNodeForStaleInventory(
  nodeId: string,
  session?: TeamSession | null,
) {
  return prisma.storageNode.findFirst({
    where: {
      id: nodeId,
      driver: { in: sshBoundDrivers },
      ...liveCustomerRowsWhere(),
      ...(session ? teamWhere(session) : {}),
    },
    select: SFTP_STALE_INVENTORY_NODE_SELECT,
  });
}
