import { localizeStoredSentence, localizeStoredText } from "@/lib/i18n/stored-sentences";
import { isUniqueViolation, prisma } from "@/lib/db";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import type { Prisma } from "@prisma/client";
import { activeCustomerTeamWhere, liveCustomerRowsWhere, lockLiveCustomer } from "@/lib/auth/team-scope";
import { ForbiddenError, NotFoundError, ValidationError } from "@/lib/errors";
import {
  assertStorageAccess,
  getStorageAccessCapabilities,
  getStorageAccessCapabilityKey,
  indexedAncestors,
  isCaseInsensitiveStorageNode,
  normalizeStorageTargetDirectory,
  storageAccessDeniedCopy,
} from "@/lib/storage";
import { isStorageDriverName } from "@/lib/storage/client";
import {
  FILE_OPERATION_JOB_TYPE,
  type FileOperationInput,
  fileOperationSchema,
} from "@/lib/files/operation-schema";
import { hashToInt32 } from "@/lib/concurrency/advisory-lock";
import { apiCopy } from "@/lib/i18n/api-copy";
import type { SessionPayload } from "@/lib/auth/session";
import type { Locale } from "@/lib/i18n/core";

export async function enqueueFileOperation(session: SessionPayload, body: FileOperationInput, locale: Locale) {
  const apiTokenId = verifiedBearerTokenId(session);
  const target = normalizeStorageTargetDirectory(body.targetDir);
  if (body.action !== "delete" && !target.ok)
    throw new ValidationError(target.reason);
  const matchesRequest = (job: {
    createdBy: string | null;
    teamId: string | null;
    type: string;
    payload: unknown;
  }) => {
    const saved = job.payload as Record<string, unknown>;
    const requestedIds = saved.requestedFileEntryIds ?? saved.fileEntryIds;
    return (
      job.createdBy === session.userId &&
      (saved.apiTokenId ?? null) === apiTokenId &&
      (!session.currentTeamId || job.teamId === session.currentTeamId) &&
      job.type === FILE_OPERATION_JOB_TYPE &&
      saved.action === body.action &&
      saved.targetDir === body.targetDir &&
      saved.policy === body.policy &&
      saved.targetNodeId === body.targetNodeId &&
      Array.isArray(requestedIds) &&
      JSON.stringify([...requestedIds].sort()) ===
        JSON.stringify([...body.fileEntryIds].sort())
    );
  };
  const request = { id: body.requestId, ...activeCustomerTeamWhere(session) };
  const previous = await prisma.job.findUnique({ where: request });
  if (previous) {
    if (!matchesRequest(previous))
      throw new ValidationError(apiCopy("apiCopy.files.op.requestUsed"));
    return { id: previous.id };
  }
  const entries = await prisma.fileEntry.findMany({
    where: {
      id: { in: body.fileEntryIds },
      isDeleted: false,
      storageNode: activeCustomerTeamWhere(session),
    },
    select: {
      id: true,
      storageNodeId: true,
      storageNode: { select: { teamId: true, driver: true, basePath: true, server: { select: { operatingSystem: true } } } },
      relativePath: true,
      entryType: true,
    },
  });
  if (entries.length !== body.fileEntryIds.length)
    throw new NotFoundError(apiCopy("apiCopy.files.op.unavailable"));
  const crossing = body.action !== "delete" && body.targetNodeId
    ? entries.filter(entry => entry.storageNodeId !== body.targetNodeId) : [];
  const targetTeams = crossing.length && body.targetNodeId
    ? [await assertTransferTarget(session, { ...body, targetNodeId: body.targetNodeId }, crossing)] : [];
  const capabilities = await getStorageAccessCapabilities({ session, targets: entries });
  const accessFor = (entry: (typeof entries)[number]) => {
    const key = getStorageAccessCapabilityKey(entry);
    return key === null ? undefined : capabilities.get(key);
  };
  if (body.action === "move") {
    for (const entry of crossing) {
      if (accessFor(entry)?.canDelete) continue;
      // A cross-node delete refusal has a specific reason and takes precedence over generic source errors.
      const access = await assertStorageAccess({
        session, storageNodeId: entry.storageNodeId, relativePath: entry.relativePath, operation: "delete",
      });
      if (!access.allowed) throw new ForbiddenError(storageAccessDeniedCopy(access.reason));
    }
  }
  const allowed = entries.every(entry => {
    const access = accessFor(entry);
    if (body.action === "delete") return access?.canDelete;
    return access?.canRead && (body.action === "copy" || access.canWrite);
  });
  if (!allowed) throw new ForbiddenError(apiCopy("apiCopy.files.op.unavailable"));
  // A selected directory already handles its descendants. compat(remove by 2027-06-30): an index of a
  // case-insensitive node written before 2026-11-23 can spell the same parent differently in a child's path.
  const directories = new Map<string, Set<string>>();
  const keyOf = (entry: (typeof entries)[number]) => isCaseInsensitiveStorageNode(entry.storageNode)
    ? entry.relativePath.toLowerCase() : entry.relativePath;
  for (const entry of entries) {
    if (entry.entryType !== "DIRECTORY") continue;
    const paths = directories.get(entry.storageNodeId) ?? new Set<string>();
    paths.add(keyOf(entry));
    directories.set(entry.storageNodeId, paths);
  }
  const ids = entries
    .filter(entry => {
      const paths = directories.get(entry.storageNodeId);
      return !paths || !indexedAncestors(keyOf(entry)).slice(0, -1).some(parent => paths.has(parent));
    })
    .map((entry) => entry.id);
  // The customer whose files these are, also in the view of all customers: the job goes with the customer when that one
  // is archived. Files of several customers belong to none.
  const owners = new Set([...entries.map((entry) => entry.storageNode.teamId), ...targetTeams]);
  const teamId = owners.size === 1 ? [...owners][0]! : session.currentTeamId;
  const payload = {
    ...body,
    ...(apiTokenId && { apiTokenId }),
    locale,
    fileEntryIds: ids,
    requestedFileEntryIds: body.fileEntryIds,
    names: Object.fromEntries(
      entries.map((entry) => [entry.id, entry.relativePath]),
    ),
  };
  const job = await prisma.$transaction(async (tx) => {
    if (teamId) await lockLiveCustomer(tx, teamId);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(45087, ${hashToInt32(body.requestId)})`;
    const existing = await tx.job.findUnique({ where: request });
    if (existing) {
      if (!matchesRequest(existing))
        throw new ValidationError(apiCopy("apiCopy.files.op.requestUsed"));
      return existing;
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(45088, ${hashToInt32(session.userId)})`;
    const pending = await tx.job.count({
      where: {
        ...liveCustomerRowsWhere(),
        type: FILE_OPERATION_JOB_TYPE,
        createdBy: session.userId,
        status: { in: ["PENDING", "RUNNING"] },
      },
    });
    if (pending >= 20)
      throw new ValidationError(apiCopy("apiCopy.files.op.queueFull"));
    return tx.job.create({
      data: {
        id: body.requestId,
        type: FILE_OPERATION_JOB_TYPE,
        title: `${body.action} ${ids.length}`,
        payload,
        createdBy: session.userId,
        teamId,
        // A copy to another node survives a worker restart: the next attempt goes on where it stopped.
        maxAttempts: crossing.length ? 3 : 1,
        targetStorageNodeId: crossing.length ? body.targetNodeId : entries[0]?.storageNodeId,
      },
    });
  }).catch((error: unknown) => {
    // Request ids are unique even across customers the caller cannot see.
    if (isUniqueViolation(error)) throw new ValidationError(apiCopy("apiCopy.files.op.requestUsed"));
    throw error;
  });
  return { id: job.id };
}

/**
 * Before a copy or move to another node is queued: the target is a node of this customer the person may write to at
 * the destination and both nodes have a driver that can stream and publish.
 * Returns the customer of the target.
 */
async function assertTransferTarget(
  session: SessionPayload,
  body: FileOperationInput & { targetNodeId: string },
  crossing: Array<{ storageNode: { driver: string } }>,
) {
  const target = await prisma.storageNode.findFirst({ where: { id: body.targetNodeId, ...activeCustomerTeamWhere(session) }, select: { id: true, driver: true, teamId: true } });
  if (!target) throw new NotFoundError(apiCopy("apiCopy.files.transfer.targetMissing"));
  const unsupported = [target.driver, ...crossing.map(entry => entry.storageNode.driver)].find(driver => !isStorageDriverName(driver));
  if (unsupported) throw new ValidationError(apiCopy("apiCopy.files.transfer.unsupported", { v0: unsupported }));
  const write = await assertStorageAccess({ session, storageNodeId: target.id, relativePath: body.targetDir, operation: "write" });
  if (!write.allowed) throw new ForbiddenError(storageAccessDeniedCopy(write.reason));
  return target.teamId;
}

function firstName(payload: unknown, id: string | undefined): string | null {
  const names = (payload as { names?: Record<string, unknown> } | null)?.names;
  const path = id === undefined ? undefined : names?.[id];
  return typeof path === "string" ? path.slice(path.lastIndexOf("/") + 1) || null : null;
}

export async function listFileOperations(session: SessionPayload) {
  const scope = {
    type: FILE_OPERATION_JOB_TYPE,
    createdBy: session.userId,
    ...activeCustomerTeamWhere(session),
  };
  const select = {
    id: true,
    title: true,
    status: true,
    progress: true,
    result: true,
    errorMessage: true,
    createdAt: true,
    payload: true,
  } as const;
  const [active, recent] = await Promise.all([
    prisma.job.findMany({
      where: { ...scope, status: { in: ["PENDING", "RUNNING"] } },
      orderBy: { createdAt: "asc" },
      take: 20,
      select,
    }),
    prisma.job.findMany({
      where: { ...scope, status: { notIn: ["PENDING", "RUNNING"] } },
      orderBy: { createdAt: "desc" },
      take: 30,
      select,
    }),
  ]);
  const jobs = [
    ...new Map([...active, ...recent].map((job) => [job.id, job])).values(),
  ];
  const targets = jobs.flatMap((job) => (job.payload as { targetNodeId?: unknown } | null)?.targetNodeId ?? []).filter((id): id is string => typeof id === "string");
  const nodes = targets.length
    ? await prisma.storageNode.findMany({ where: { id: { in: [...new Set(targets)] }, ...activeCustomerTeamWhere(session) }, select: { id: true, name: true } }) : [];
  const nodeNames = new Map(nodes.map((node) => [node.id, node.name]));
  return {
    jobs: jobs.map(({ payload, ...job }) => {
      const parsed = fileOperationSchema.safeParse(payload);
      const results =
        (
          job.result as {
            items?: Array<{ id: string; state: string; error?: string }>;
          } | null
        )?.items ?? [];
      for (const item of results) if (typeof item.error === "string") item.error = localizeStoredSentence(item.error);
      const retryIds = parsed.success
        ? parsed.data.fileEntryIds.filter(
            (id) =>
              !results.some(
                (item) => item.id === id && item.state !== "error",
              ),
          )
        : [];
      // A copy to another node ends its progress with "<done>/<total>B": the page draws that as a bar.
      const bytes = /^(.*) (\d+)\/(\d+)B$/.exec(job.progress ?? "");
      return {
        ...job,
        progress: bytes ? bytes[1]! : localizeStoredText(job.progress),
        errorMessage: localizeStoredText(job.errorMessage),
        bytes: bytes ? { done: Number(bytes[2]), total: Number(bytes[3]) } : null,
        // What it is about: the first item by name, and the node a copy or move goes to when that is another one.
        name: parsed.success ? firstName(payload, parsed.data.fileEntryIds[0]) : null,
        targetNodeName: parsed.success ? nodeNames.get(parsed.data.targetNodeId ?? "") ?? null : null,
        // Structured action + count so clients never have to parse the
        // display title (`"${action} ${count}"`) to derive i18n keys.
        action: parsed.success ? parsed.data.action : null,
        count: parsed.success ? parsed.data.fileEntryIds.length : null,
        cancelRequested: Boolean(
          (payload as Record<string, unknown>).cancelRequested,
        ),
        retry:
          parsed.success &&
          ["FAILED", "CANCELLED"].includes(job.status) &&
          retryIds.length
            ? { ...parsed.data, fileEntryIds: retryIds }
            : null,
      };
    }),
  };
}

export async function cancelFileOperation(session: SessionPayload, id: string) {
  const own: Prisma.JobWhereInput = { id, createdBy: session.userId, type: FILE_OPERATION_JOB_TYPE, ...activeCustomerTeamWhere(session) };
  const where: Prisma.JobWhereInput = { ...own, status: { in: ["PENDING", "RUNNING"] } };
  // It ended between the last look at the list and the press: nothing is left to stop, which is no failure.
  const ended = async () => {
    if (await prisma.job.count({ where: own }) === 0) throw new NotFoundError(apiCopy("apiCopy.files.op.taskUnavailable"));
    return { requested: false };
  };
  const job = await prisma.job.findFirst({ where, select: { payload: true } });
  if (!job) return ended();
  const requested = await prisma.job.updateMany({
    where,
    data: {
      payload: {
        ...(job.payload as Record<string, string>),
        cancelRequested: true,
      },
    },
  });
  return requested.count ? { requested: true } : ended();
}
