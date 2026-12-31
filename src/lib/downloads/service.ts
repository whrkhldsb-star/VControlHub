import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { z } from "zod";
import type { SessionPayload } from "@/lib/auth/session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, serverTeamWhere, activeCustomerTeamWhere } from "@/lib/auth/team-scope";
import { ensureAria2Daemon, getGlobalStat } from "@/lib/aria2/service";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { logError } from "@/lib/logging";
import { downloadSourceLabel } from "@/lib/text/download-source";
import { directEndpointIdentity, directEndpointSelect } from "./direct-identity";
import { resolveDownloadView, downloadDriveSelect } from "./destination";
import { publicDownloadFields, publicDownloadText, storedByteCount } from "./dto";
import { toJsonDto } from "@/lib/format/bigint-json";
import { buildProgressText, deriveDownloadFileNameFromUrl } from "./helpers";
import { relayContentStatus } from "./relay-status";
import { taskCompletedFileRelativePath, taskDownloadAccess, taskTargetRelativePath } from "./route-helpers";
import { downloadPermissions, evaluateDownloadTargetsReadable } from "./visibility";
import { getDownloadTargetRelativePath } from "./target-path";

const RECENT_DOWNLOADS_SHOWN = 8;
const RECENT_DOWNLOADS_SCAN = 50;
const DOWNLOAD_PAGE_SIZE = 100;
// Older rows copied the entire batch, including links for other tasks.
const listOmit = { batchUrls: true } as const;
const taskDrives = {
  ...directEndpointSelect, enabled: true,
  storageNode: { select: downloadDriveSelect },
  agentFileShares: { select: { rootIdentity: true, node: { select: downloadDriveSelect } } },
} as const;

export async function listRecentDownloads(session: SessionPayload) {
  const page = (cursor?: string) => prisma.downloadTask.findMany({
    where: {
      status: "COMPLETED",
      ...activeCustomerTeamWhere(session),
      server: serverTeamWhere(session),
      OR: [{ server: { storageNode: { isNot: null } } }, { agentStorageNodeId: { not: null } }],
    },
    select: {
      id: true,
      url: true,
      fileName: true,
      targetPath: true,
      agentStorageNodeId: true, agentRootIdentity: true, directStorageNodeId: true,
      updatedAt: true, transferManifest: true,
      server: { select: taskDrives },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    // Filtered by per-path access below: reading only the newest 8 showed
    // an account with narrow grants fewer (or none) of its own downloads.
    take: RECENT_DOWNLOADS_SCAN,
  }).then(rows => rows.map(resolveDownloadView));

  const visibleTasks: Awaited<ReturnType<typeof page>> = [];
  let cursor: string | undefined;
  do {
    const tasks = await page(cursor);
    const flags = await evaluateDownloadTargetsReadable(tasks.map(task => ({
      targetPath: task.targetPath, storageNode: task.server?.storageNode ?? null,
    })), session);
    visibleTasks.push(...tasks.filter((task, i) => !task.destinationChanged && flags[i]).slice(0, RECENT_DOWNLOADS_SHOWN - visibleTasks.length));
    cursor = tasks.length === RECENT_DOWNLOADS_SCAN ? tasks.at(-1)?.id : undefined;
  } while (cursor && visibleTasks.length < RECENT_DOWNLOADS_SHOWN);

  return visibleTasks.flatMap((task) => {
    const storageNode = task.server.storageNode;
    if (!storageNode) return [];
    try {
      const directoryPath = getDownloadTargetRelativePath(storageNode.basePath, task.targetPath);
      return [{
        id: task.id,
        fileName: task.fileName || deriveDownloadFileNameFromUrl(task.url) || downloadSourceLabel(task.url),
        path: directoryPath,
        completedAt: task.updatedAt.toISOString(),
        storageNode: {
          id: storageNode.id,
          name: storageNode.name,
          driver: storageNode.driver,
        },
      }];
    } catch {
      return [];
    }
  });
}

export const downloadFiltersSchema = z.object({
  taskId: z.string().trim().min(1).optional(),
  serverId: z.string().trim().min(1).optional(),
  category: z.string().trim().min(1).optional(),
  status: z.enum(["PENDING", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"]).optional(),
  cursor: z.string().trim().min(1).optional(),
});

type DownloadFilters = z.infer<typeof downloadFiltersSchema>;

async function readDownloadPage(session: SessionPayload, filters: DownloadFilters) {
  const { taskId, serverId, category, status, cursor } = filters;
  // Limit the page to visible servers before checking each destination path.
  const where: Record<string, unknown> =
    category === "__uncategorized"
      ? {
          AND: [
            activeCustomerTeamWhere(session),
            { OR: [{ category: null }, { category: "" }] },
          ],
        }
      : { ...activeCustomerTeamWhere(session) };
  where.server = serverTeamWhere(session);
  if (taskId) where.id = taskId;
  if (serverId) where.serverId = serverId;
  if (category && category !== "__uncategorized") where.category = category;
  if (status) where.status = status;

  const page = (after?: string) => prisma.downloadTask.findMany({
    where,
    omit: listOmit,
    include: {
      server: { select: { name: true, ...taskDrives } },
      creator: { select: { id: true, username: true, displayName: true } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: DOWNLOAD_PAGE_SIZE + 1,
    ...(after ? { cursor: { id: after }, skip: 1 } : {}),
  });
  const visibleTasks = [];
  let after = cursor;
  do {
    const rows = await page(after);
    const tasks = rows.map(resolveDownloadView);
    const permissions = await downloadPermissions(tasks.map(downloadTask => ({
      downloadTask, targetPath: downloadTask.targetPath, storageNode: downloadTask.server?.storageNode ?? null,
    })), session);
    for (const [index, task] of tasks.entries()) {
      const access = permissions[index];
      if (access) visibleTasks.push({ ...task, ...access });
    }
    after = rows.length === DOWNLOAD_PAGE_SIZE + 1 ? rows.at(-1)?.id : undefined;
  } while (after && visibleTasks.length <= DOWNLOAD_PAGE_SIZE);
  const nextCursor = visibleTasks.length > DOWNLOAD_PAGE_SIZE ? visibleTasks[DOWNLOAD_PAGE_SIZE - 1]!.id : null;
  visibleTasks.splice(DOWNLOAD_PAGE_SIZE);
  return { visibleTasks, nextCursor };
}

/** Only the current, indexed file of a visible, completed download can be shared. */
export async function readDownloadForShare(session: SessionPayload, taskId: string, locale: Locale) {
  const { visibleTasks: [task] } = await readDownloadPage(session, { taskId, status: "COMPLETED" });
  const node = task?.server.storageNode;
  const path = task && taskCompletedFileRelativePath(task);
  if (!task || task.status !== "COMPLETED" || task.destinationChanged || !node || !path) {
    throw new NotFoundError(t("backend.shareLink.fileNotFound", locale));
  }
  // Pin the drive again when reading the entry. A reassigned server or a newly paired
  // Agent may contain a different file under exactly the same relative path.
  const { server } = task;
  const binding = task.agentStorageNodeId
    ? { agentFileShare: { is: { serverId: server.id, rootIdentity: task.agentRootIdentity } } }
    : { server: { is: {
      id: server.id, host: server.host, port: server.port, username: server.username,
      hostKeySha256: server.hostKeySha256, operatingSystem: server.operatingSystem, managementMode: server.managementMode,
    } } };
  return {
    storageNodeId: node.id,
    relativePath: path,
    entryType: "FILE" as const,
    ...(task.fileSize && /^\d{1,19}$/.test(task.fileSize) ? { size: BigInt(task.fileSize) } : {}),
    AND: { storageNode: { is: { basePath: node.basePath, ...binding } } },
  };
}

/** Only a currently visible and controllable task may supply a link for a new download. */
export async function readDownloadForRetry(session: SessionPayload, taskId: string, locale: Locale) {
  const { visibleTasks: [task] } = await readDownloadPage(session, { taskId });
  const node = task?.server?.storageNode;
  if (!task?.canControl || !node || task.destinationChanged || (task.status !== "FAILED" && task.status !== "CANCELLED")) {
    throw new NotFoundError(t("apiDownloads.retryUnavailable", locale));
  }
  return {
    taskId: task.id, updatedAt: task.updatedAt, teamId: task.teamId,
    basePath: node.basePath, agentRootIdentity: task.agentStorageNodeId ? task.agentRootIdentity : null,
    directEndpoint: task.agentStorageNodeId ? null : directEndpointIdentity(task.server),
    body: {
      url: task.url, serverId: task.serverId, storageNodeId: node.id, targetPath: task.targetPath,
      fileName: task.fileName ?? undefined, category: task.category ?? undefined, maxSpeedKb: task.maxSpeedKb ?? undefined,
    },
  };
}

export async function listDownloadTasks(session: SessionPayload, filters: DownloadFilters, locale: Locale) {
  let { visibleTasks, nextCursor } = await readDownloadPage(session, filters);
  const activeGids = new Map<string, (typeof visibleTasks)[number]>();
  for (const task of visibleTasks) {
    if (task.aria2Gid && ["PENDING", "RUNNING"].includes(task.status)) {
      activeGids.set(task.aria2Gid, task);
    }
  }
  // aria2 completion is only the first half of a relay workflow. The worker
  // must still copy and index the artifact on the target VPS, so GET must
  // never promote an aria2 relay task to business-level COMPLETED.
  type Aria2LiveFields = {
    status?: "FAILED";
    progress?: string;
    errorMessage?: string;
    completedBytes?: string | null;
    totalBytes?: string | null;
    downloadSpeed?: string | null;
  };
  const aria2FieldByTaskId = new Map<string, Aria2LiveFields>();
  let pageChanged = false;
  let aria2Available = false;
  if (activeGids.size > 0) {
    try {
      await ensureAria2Daemon();
      aria2Available = true;
      const updates: Promise<unknown>[] = [];
      for (const [gid, task] of activeGids) {
        const taskId = task.id;
        updates.push(
          relayContentStatus(gid).then(({ status: a }) => {
            const terminalUpdate: Aria2LiveFields = {
              progress: a.status === "complete" ? encodeStructuredMessage({ code: "apiDownloads.transferPending" }) : buildProgressText(a),
              completedBytes: storedByteCount(a.completedLength),
              totalBytes: storedByteCount(a.totalLength),
              downloadSpeed: storedByteCount(a.downloadSpeed),
            };
            if (a.status === "error" || a.status === "removed") {
              terminalUpdate.status = "FAILED";
              terminalUpdate.errorMessage = encodeStructuredMessage({ code: "apiDownloads.aria2ErrorWithStatus", params: { status: a.status } });
            }
            return prisma.downloadTask
              .updateMany({ where: { id: taskId, status: task.status, aria2Gid: gid, updatedAt: task.updatedAt }, data: terminalUpdate })
              .then(({ count }) => {
                if (count) aria2FieldByTaskId.set(taskId, terminalUpdate);
                else pageChanged = true;
              });
          }),
        );
      }
      for (const outcome of await Promise.allSettled(updates)) {
        if (outcome.status === "rejected") logError("[DownloadAPI] aria2 status not stored:", outcome.reason);
      }
    } catch (err) {
      logError("[DownloadAPI] aria2 refresh skipped:", err);
    }
  }

  // A concurrent cancel, purge or drive change can invalidate both the
  // permissions and the cursor. Rebuild once without asking the daemon again.
  if (pageChanged) {
    ({ visibleTasks, nextCursor } = await readDownloadPage(session, filters));
    aria2FieldByTaskId.clear();
  }
  const viewConnection = sessionHasPermission(session, "storage:manage-node");
  const safe = visibleTasks.map((task) => {
    const merged = { ...task, ...aria2FieldByTaskId.get(task.id) };
    const downloadAccess = taskDownloadAccess({ ...merged, locale, viewConnection });
    const relativeTargetPath = taskTargetRelativePath(merged);
    const rest = publicDownloadFields(merged);
    const server = rest.server ? (() => {
      const { id, name, host, storageNode } = rest.server;
      return {
        id, name, host: viewConnection ? host : "",
        storageNode: !viewConnection && storageNode
          ? { ...storageNode, basePath: "", host: null, port: null, publicBaseUrl: null }
          : storageNode,
      };
    })() : rest.server;
    return {
      ...rest,
      // A retry belongs to its operator, who need not have supplied the link. Even authorship
      // cannot establish ownership of the original credential. Never make a label a usable URL.
      url: isGlobalTeamManager(session) ? rest.url : "",
      sourceLabel: downloadSourceLabel(rest.url),
      progress: publicDownloadText(rest.progress, locale, rest.url),
      errorMessage: publicDownloadText(rest.errorMessage, locale, rest.url),
      server,
      targetPath: viewConnection ? rest.targetPath : `/${relativeTargetPath ?? ""}`,
      pid: rest.pid ?? null,
      aria2Gid: rest.aria2Gid ?? null,
      category: rest.category ?? null,
      maxSpeedKb: rest.maxSpeedKb ?? null,
      totalBytes: rest.totalBytes ?? null,
      completedBytes: rest.completedBytes ?? null,
      downloadSpeed: rest.downloadSpeed ?? null,
      fileSize: rest.fileSize ?? null,
      isBatch: rest.isBatch ?? false,
      batchUrls: null,
      downloadAccess,
    };
  });

  // The daemon's totals cover every customer's downloads: only the platform sees them.
  let globalStat = null;
  if (aria2Available && isGlobalTeamManager(session)) {
    try {
      globalStat = await getGlobalStat();
    } catch (err) {
      logError("[DownloadAPI] globalStat fetch failed:", err);
    }
  }
  return toJsonDto({ tasks: safe, globalStat, nextCursor });
}
