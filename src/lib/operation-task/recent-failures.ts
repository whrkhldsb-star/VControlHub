import { CommandRequestStatus, DownloadTaskStatus, JobStatus, SyncJobStatus } from "@prisma/client";

import { sessionHasPermission } from "@/lib/auth/authorization";
import type { TeamSession } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { selectedDownloadDrive } from "@/lib/downloads/destination";
import { filterLegacyJobTargets } from "@/lib/job/visibility";
import { visibleSyncPaths } from "@/lib/sync/service-crud";
import {
  deploymentStatusWhere, jobOutcomeDifferences, KNOWN_RAW_STATUSES, mapOperationStatus, operationTaskOwnerWhere,
  rawStatusWhere, visibleSourceWhere,
} from "./counts";
import { evaluateDownloadTargetsReadable, jobStatusOverrides } from "./detail-visibility";
import type { OperationTaskSource, OperationTaskStatus } from "./dto";

export type RecentFailure = {
  id: string;
  source: OperationTaskSource;
  /** Empty for a command: whether its title may be shown depends on who may read its body. */
  title: string;
  taskType: string | null;
  updatedAt: Date;
};

const FAILED: ReadonlySet<OperationTaskStatus> = new Set(["failed"]);
const PAGE_SIZE = 500;
const NEWEST_FIRST = [{ updatedAt: "desc" as const }, { id: "asc" as const }];
const DRIVE = { select: { id: true, basePath: true } } as const;

/** Equal times always name the same task: by source, then id. */
function isNewer(a: RecentFailure, b: RecentFailure | undefined) {
  if (!b) return true;
  const time = a.updatedAt.getTime() - b.updatedAt.getTime();
  if (time !== 0) return time > 0;
  return a.source === b.source ? a.id < b.id : a.source < b.source;
}

async function eachPage<T extends { id: string }>(read: (after: string | undefined) => Promise<T[]>, visit: (rows: T[]) => Promise<void> | void) {
  for (let after: string | undefined; ;) {
    const rows = await read(after);
    await visit(rows);
    if (rows.length < PAGE_SIZE) return;
    after = rows.at(-1)!.id;
  }
}

/**
 * Tasks whose shown outcome is a failure dated within the window, and the newest of them, decided by the task
 * centre's own rules: the same sources, owner scope, detail outcomes and path grants as its failed filter. A VPS
 * backup whose record completed after its executor job failed is a completed task here as it is there.
 */
export async function summarizeRecentFailures(session: TeamSession, window: { gte: Date; lte: Date }) {
  const scopes = visibleSourceWhere(session, operationTaskOwnerWhere(session), sessionHasPermission(session, "deploy:read"));
  const within = (at: Date) => at >= window.gte && at <= window.lte;
  const failed = (values: readonly string[], openEnded = false) => rawStatusWhere(FAILED, values, openEnded) ?? { id: { in: [] } };
  const page = (after: string | undefined) => ({ ...(after && { id: { gt: after } }) });
  const summary: { count: number; latest: RecentFailure | undefined } = { count: 0, latest: undefined };
  const add = (n: number, newest: RecentFailure | null) => {
    summary.count += n;
    if (newest && isNewer(newest, summary.latest)) summary.latest = newest;
  };

  const jobs = async () => {
    // Most jobs show their own status and are counted in the database.
    const differences = jobOutcomeDifferences(session, scopes.jobLinks);
    const own = { AND: [scopes.jobs, { status: JobStatus.FAILED, updatedAt: window }], NOT: { OR: differences } };
    const [n, newest] = await Promise.all([
      prisma.job.count({ where: own }),
      prisma.job.findFirst({ where: own, orderBy: NEWEST_FIRST, select: { id: true, title: true, type: true, updatedAt: true } }),
    ]);
    add(n, newest && { id: newest.id, source: "job", title: newest.title, taskType: newest.type, updatedAt: newest.updatedAt });
    // The others show a readable detail's outcome and time instead: decided per reader, as the list decides them.
    const dated = Object.entries(scopes.jobLinks).map(([relation, { where }]) => ({ [relation]: { is: { AND: [where, { updatedAt: window }] } } }));
    await eachPage(after => prisma.job.findMany({
      where: { AND: [scopes.jobs, { OR: differences }, { OR: [{ updatedAt: window }, ...dated] }], ...page(after) },
      select: { id: true, title: true, type: true, status: true, updatedAt: true, targetServerId: true, payload: true, ...scopes.jobLinks },
      orderBy: { id: "asc" }, take: PAGE_SIZE,
    }), async rows => {
      const visible = await filterLegacyJobTargets(rows, session);
      const overrides = await jobStatusOverrides(visible, session);
      for (const row of visible) {
        const { status, updatedAt } = overrides.get(row.id) ?? row;
        if (mapOperationStatus(status) === "failed" && within(updatedAt)) {
          add(1, { id: row.id, source: "job", title: row.title, taskType: row.type, updatedAt });
        }
      }
    });
  };

  const commands = async () => {
    if (!sessionHasPermission(session, "command:read")) return;
    const where = { AND: [scopes.commands, failed(Object.values(CommandRequestStatus)), { updatedAt: window }] };
    const [n, newest] = await Promise.all([
      prisma.commandRequest.count({ where }),
      prisma.commandRequest.findFirst({
        where, orderBy: NEWEST_FIRST,
        select: { id: true, updatedAt: true, scheduledTaskRuns: { take: 1, select: { scheduledTask: { select: { name: true } } } } },
      }),
    ]);
    const schedule = newest?.scheduledTaskRuns[0]?.scheduledTask;
    add(n, newest && { id: newest.id, source: schedule ? "scheduled" : "command", title: schedule?.name ?? "", taskType: null, updatedAt: newest.updatedAt });
  };

  const backups = async () => {
    if (!sessionHasPermission(session, "backup:read")) return;
    const where = { AND: [scopes.backups, failed(KNOWN_RAW_STATUSES, true), { updatedAt: window }] };
    const [n, newest] = await Promise.all([
      prisma.backupRecord.count({ where }),
      prisma.backupRecord.findFirst({ where, orderBy: NEWEST_FIRST, select: { id: true, type: true, updatedAt: true } }),
    ]);
    add(n, newest && { id: newest.id, source: "backup", title: `${newest.type} backup`, taskType: newest.type, updatedAt: newest.updatedAt });
  };

  const deployments = async () => {
    const status = deploymentStatusWhere(FAILED);
    if (!sessionHasPermission(session, "deploy:read") || !status) return;
    // A deployment's outcome is its command's, and so is the time it failed.
    const dated = { OR: [{ commandRequest: { is: { updatedAt: window } } }, { commandRequest: { is: null }, updatedAt: window }] };
    await eachPage(after => prisma.deploymentRun.findMany({
      where: { AND: [scopes.owner, status, dated], ...page(after) },
      select: { id: true, updatedAt: true, template: { select: { name: true } }, commandRequest: { select: { updatedAt: true } } },
      orderBy: { id: "asc" }, take: PAGE_SIZE,
    }), rows => {
      for (const row of rows) {
        add(1, { id: row.id, source: "deployment", title: row.template.name, taskType: null, updatedAt: row.commandRequest?.updatedAt ?? row.updatedAt });
      }
    });
  };

  const downloads = async () => {
    if (!sessionHasPermission(session, "storage:read")) return;
    await eachPage(after => prisma.downloadTask.findMany({
      where: { AND: [scopes.downloads, failed(Object.values(DownloadTaskStatus)), { updatedAt: window }], ...page(after) },
      select: {
        id: true, fileName: true, updatedAt: true, targetPath: true, agentStorageNodeId: true, directStorageNodeId: true,
        server: { select: { storageNode: DRIVE, agentFileShares: { select: { node: DRIVE } } } },
      },
      orderBy: { id: "asc" }, take: PAGE_SIZE,
    }), async rows => {
      const readable = await evaluateDownloadTargetsReadable(rows.map(row => ({
        targetPath: row.targetPath, storageNode: selectedDownloadDrive(row.server, row.agentStorageNodeId, row.directStorageNodeId),
      })), session);
      // The address can carry a signed key: a file without a name is named by its task.
      rows.forEach((row, index) => {
        if (readable[index]) add(1, { id: row.id, source: "download", title: row.fileName || row.id, taskType: null, updatedAt: row.updatedAt });
      });
    });
  };

  const syncs = async () => {
    if (!sessionHasPermission(session, "storage:read")) return;
    await eachPage(after => prisma.syncJob.findMany({
      where: { AND: [scopes.syncs, failed(Object.values(SyncJobStatus)), { updatedAt: window }], ...page(after) },
      select: { id: true, name: true, updatedAt: true, sourceServerId: true, targetServerId: true, sourcePath: true, targetPath: true },
      orderBy: { id: "asc" }, take: PAGE_SIZE,
    }), async rows => {
      for (const row of rows.filter(await visibleSyncPaths(rows, session))) {
        add(1, { id: row.id, source: "sync", title: row.name, taskType: null, updatedAt: row.updatedAt });
      }
    });
  };

  await Promise.all([jobs(), commands(), backups(), deployments(), downloads(), syncs()]);
  return summary;
}
