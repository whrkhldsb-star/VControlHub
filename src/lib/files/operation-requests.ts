import { prisma } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { teamWhere } from "@/lib/auth/team-scope";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { assertStorageAccess, indexedAncestors, isCaseInsensitiveStorageNode, normalizeStorageTargetDirectory } from "@/lib/storage";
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
      job.teamId === (session.currentTeamId ?? null) &&
      job.type === FILE_OPERATION_JOB_TYPE &&
      saved.action === body.action &&
      saved.targetDir === body.targetDir &&
      saved.policy === body.policy &&
      Array.isArray(requestedIds) &&
      JSON.stringify([...requestedIds].sort()) ===
        JSON.stringify([...body.fileEntryIds].sort())
    );
  };
  const previous = await prisma.job.findUnique({
    where: { id: body.requestId },
  });
  if (previous) {
    if (!matchesRequest(previous))
      throw new ValidationError(apiCopy("apiCopy.files.op.requestUsed"));
    return { id: previous.id };
  }
  const entries = await prisma.fileEntry.findMany({
    where: {
      id: { in: body.fileEntryIds },
      isDeleted: false,
      storageNode: teamWhere(session),
    },
    select: {
      id: true,
      storageNodeId: true,
      storageNode: { select: { driver: true, basePath: true, server: { select: { operatingSystem: true } } } },
      relativePath: true,
      entryType: true,
    },
  });
  if (entries.length !== body.fileEntryIds.length)
    throw new ValidationError(apiCopy("apiCopy.files.op.unavailable"));
  for (let offset = 0; offset < entries.length; offset += 20) {
    const slice = entries.slice(offset, offset + 20);
    const ops: Array<"read" | "write" | "delete"> =
      body.action === "copy"
        ? ["read"]
        : body.action === "delete"
          ? ["delete"]
          : body.action === "move"
            ? ["read", "write"]
            : ["write"];
    const access = await Promise.all(
      slice.flatMap((entry) =>
        ops.map((operation) =>
          assertStorageAccess({
            session,
            storageNodeId: entry.storageNodeId,
            relativePath: entry.relativePath,
            operation,
          }),
        ),
      ),
    );
    if (access.some((item) => !item.allowed))
      throw new ForbiddenError(apiCopy("apiCopy.files.op.unavailable"));
  }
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
  const payload = {
    ...body,
    locale,
    fileEntryIds: ids,
    requestedFileEntryIds: body.fileEntryIds,
    names: Object.fromEntries(
      entries.map((entry) => [entry.id, entry.relativePath]),
    ),
  };
  const job = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(45087, ${hashToInt32(body.requestId)})`;
    const existing = await tx.job.findUnique({
      where: { id: body.requestId },
    });
    if (existing) {
      if (!matchesRequest(existing))
        throw new ValidationError(apiCopy("apiCopy.files.op.requestUsed"));
      return existing;
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(45088, ${hashToInt32(session.userId)})`;
    const pending = await tx.job.count({
      where: {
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
        teamId: session.currentTeamId,
        maxAttempts: 1,
        targetStorageNodeId: entries[0]?.storageNodeId,
      },
    });
  });
  return { id: job.id };
}

export async function listFileOperations(session: SessionPayload) {
  const scope = {
    type: FILE_OPERATION_JOB_TYPE,
    createdBy: session.userId,
    ...teamWhere(session),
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
  return {
    jobs: jobs.map(({ payload, ...job }) => {
      const parsed = fileOperationSchema.safeParse(payload);
      const results =
        (
          job.result as {
            items?: Array<{ id: string; state: string }>;
          } | null
        )?.items ?? [];
      const retryIds = parsed.success
        ? parsed.data.fileEntryIds.filter(
            (id) =>
              !results.some(
                (item) => item.id === id && item.state !== "error",
              ),
          )
        : [];
      return {
        ...job,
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
  const where: Prisma.JobWhereInput = {
    id,
    createdBy: session.userId,
    type: FILE_OPERATION_JOB_TYPE,
    ...teamWhere(session),
    status: { in: ["PENDING", "RUNNING"] },
  };
  const job = await prisma.job.findFirst({ where, select: { payload: true } });
  if (!job) throw new ValidationError(apiCopy("apiCopy.files.op.taskUnavailable"));
  const requested = await prisma.job.updateMany({
    where,
    data: {
      payload: {
        ...(job.payload as Record<string, string>),
        cancelRequested: true,
      },
    },
  });
  if (!requested.count) throw new ValidationError(apiCopy("apiCopy.files.op.taskUnavailable"));
  return { requested: true };
}
