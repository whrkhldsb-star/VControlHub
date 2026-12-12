import { z } from "zod";
import type { SessionPayload } from "@/lib/auth/session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { isGlobalTeamManager, serverTeamWhere, teamWhere } from "@/lib/auth/team-scope";
import { ensureAria2Daemon, getGlobalStat } from "@/lib/aria2/service";
import { prisma } from "@/lib/db";
import { t, type Locale } from "@/lib/i18n/service-translations";
import { logError } from "@/lib/logging";
import { resolveTaskDrive, downloadDriveSelect } from "./destination";
import { downloadDto, storedByteCount } from "./dto";
import { buildProgressText, deriveDownloadFileNameFromUrl } from "./helpers";
import { relayContentStatus } from "./relay-status";
import { canAccessDownloadTask, taskDownloadAccess, taskTargetRelativePath } from "./route-helpers";
import { getDownloadTargetRelativePath } from "./target-path";
import { parseTransferManifest, relayPauseDeadline, relayPauseReceipt } from "./transfer-manifest";

const RECENT_DOWNLOADS_SHOWN = 8;
const RECENT_DOWNLOADS_SCAN = 50;
const DOWNLOAD_PAGE_SIZE = 100;

export async function listRecentDownloads(session: SessionPayload) {
  const page = (cursor?: string) => prisma.downloadTask.findMany({
    where: {
      status: "COMPLETED",
      ...teamWhere(session),
      server: serverTeamWhere(session),
      OR: [{ server: { storageNode: { isNot: null } } }, { agentStorageNodeId: { not: null } }],
    },
    select: {
      id: true,
      url: true,
      fileName: true,
      targetPath: true,
      agentStorageNodeId: true, directStorageNodeId: true,
      updatedAt: true,
      server: {
        select: {
          storageNode: { select: downloadDriveSelect }, agentFileShares: { select: { node: { select: downloadDriveSelect } } },
        },
      },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    // Filtered by per-path access below: reading only the newest 8 showed
    // an account with narrow grants fewer (or none) of its own downloads.
    take: RECENT_DOWNLOADS_SCAN,
  }).then(rows => rows.map(resolveTaskDrive));

  const visibleTasks: Awaited<ReturnType<typeof page>> = [];
  let cursor: string | undefined;
  do {
    const tasks = await page(cursor);
    const flags = await Promise.all(tasks.map(task => canAccessDownloadTask({ session, task, operation: "read" })));
    visibleTasks.push(...tasks.filter((_, i) => flags[i]).slice(0, RECENT_DOWNLOADS_SHOWN - visibleTasks.length));
    cursor = tasks.length === RECENT_DOWNLOADS_SCAN ? tasks.at(-1)?.id : undefined;
  } while (cursor && visibleTasks.length < RECENT_DOWNLOADS_SHOWN);

  return visibleTasks.flatMap((task) => {
    const storageNode = task.server.storageNode;
    if (!storageNode) return [];
    try {
      const directoryPath = getDownloadTargetRelativePath(storageNode.basePath, task.targetPath);
      return [{
        id: task.id,
        fileName: task.fileName || deriveDownloadFileNameFromUrl(task.url) || task.url,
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
  serverId: z.string().trim().min(1).optional(),
  category: z.string().trim().min(1).optional(),
  status: z.enum(["PENDING", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"]).optional(),
  cursor: z.string().trim().min(1).optional(),
});

export async function listDownloadTasks(session: SessionPayload, filters: z.infer<typeof downloadFiltersSchema>, locale: Locale) {
  const { serverId, category, status, cursor } = filters;
  // Limit the page to visible servers before checking each destination path.
  const where: Record<string, unknown> =
    category === "__uncategorized"
      ? {
          AND: [
            teamWhere(session),
            { OR: [{ category: null }, { category: "" }] },
          ],
        }
      : { ...teamWhere(session) };
  where.server = serverTeamWhere(session);
  if (serverId) where.serverId = serverId;
  if (category && category !== "__uncategorized") where.category = category;
  if (status) where.status = status;

  const page = (after?: string) => prisma.downloadTask.findMany({
    where,
    include: {
      server: { select: { id: true, name: true, host: true, storageNode: { select: downloadDriveSelect }, agentFileShares: { select: { node: { select: downloadDriveSelect } } } } },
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
    const tasks = rows.map(resolveTaskDrive);
    const flags = await Promise.all(tasks.map(task => canAccessDownloadTask({ session, task, operation: "read" })));
    visibleTasks.push(...tasks.filter((_, index) => flags[index]));
    after = rows.length === DOWNLOAD_PAGE_SIZE + 1 ? rows.at(-1)?.id : undefined;
  } while (after && visibleTasks.length <= DOWNLOAD_PAGE_SIZE);
  const nextCursor = visibleTasks.length > DOWNLOAD_PAGE_SIZE ? visibleTasks[DOWNLOAD_PAGE_SIZE - 1]!.id : null;
  visibleTasks.splice(DOWNLOAD_PAGE_SIZE);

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
    transferManifest?: ReturnType<typeof relayPauseReceipt>;
  };
  const aria2FieldByTaskId = new Map<string, Aria2LiveFields>();
  // Rows that changed while aria2 was asked (cancelled, say): shown as stored.
  const storedTaskById = new Map<string, Awaited<ReturnType<typeof prisma.downloadTask.findUnique>>>();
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
              progress: a.status === "complete" ? t("apiDownloads.transferPending", locale) : buildProgressText(a),
              completedBytes: storedByteCount(a.completedLength),
              totalBytes: storedByteCount(a.totalLength),
              downloadSpeed: storedByteCount(a.downloadSpeed),
            };
            if (a.status === "error" || a.status === "removed") {
              terminalUpdate.status = "FAILED";
              terminalUpdate.errorMessage = t("apiDownloads.aria2ErrorWithStatus", locale, { status: a.status });
            }
            // Legacy pauses use the last write time for their deadline. Save it
            // before this progress write advances updatedAt.
            if (task.status === "PENDING" && !terminalUpdate.status && !parseTransferManifest(task.transferManifest)) {
              terminalUpdate.transferManifest = relayPauseReceipt(task.transferManifest, relayPauseDeadline(task));
            }
            return prisma.downloadTask
              .updateMany({ where: { id: taskId, status: task.status, aria2Gid: gid, updatedAt: task.updatedAt }, data: terminalUpdate })
              .then(async ({ count }) => {
                if (count) {
                  aria2FieldByTaskId.set(taskId, terminalUpdate);
                  return;
                }
                const stored = await prisma.downloadTask.findUnique({ where: { id: taskId } });
                if (stored) storedTaskById.set(taskId, stored);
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

  const viewConnection = sessionHasPermission(session, "storage:manage-node");
  const safe = visibleTasks.map((task) => {
    const merged = { ...task, ...(storedTaskById.get(task.id) ?? {}), ...(aria2FieldByTaskId.get(task.id) ?? {}) };
    const downloadAccess = taskDownloadAccess({ ...merged, locale, viewConnection });
    const relativeTargetPath = taskTargetRelativePath(merged);
    const { transferManifest: _transferManifest, ...rest } = merged as typeof merged & { transferManifest?: unknown };
    const server = rest.server ? (() => {
      const { agentFileShares: _shares, ...srv } = rest.server as typeof rest.server & { agentFileShares?: unknown };
      if (viewConnection) return srv;
      return {
        ...srv,
        host: "",
        storageNode: srv.storageNode
          ? { ...srv.storageNode, basePath: "", host: null, port: null, publicBaseUrl: null }
          : null,
      };
    })() : rest.server;
    return {
      ...rest,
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
      batchUrls: rest.batchUrls ?? null,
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
  return downloadDto({ tasks: safe, globalStat, nextCursor });
}
