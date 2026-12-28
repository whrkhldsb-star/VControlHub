import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { loadExecutionActor } from "@/lib/auth/execution-actor";
import { jobTokenSession } from "@/lib/auth/job-token-session";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { prisma } from "@/lib/db";
import { createLogger } from "@/lib/logging";
import { isRecord } from "@/lib/type-guards";

export const notifyLogger = createLogger("downloads-notify");

export type DownloadAuthority = { apiTokenId?: string | null; retryTaskId?: string };

/** A malformed credential must still reach the worker so it can fail the task linked to the job. */
export function downloadAuthority(payload: unknown): DownloadAuthority {
  if (!isRecord(payload) || !Object.hasOwn(payload, "apiTokenId")) return {};
  return {
    apiTokenId: typeof payload.apiTokenId === "string" ? payload.apiTokenId : null,
    ...(typeof payload.retryTaskId === "string" && { retryTaskId: payload.retryTaskId }),
  };
}

/** Recheck the same credential at dispatch and when a relay publishes a file, within its transaction when present. */
export async function loadDownloadActor(
  userId: string | null | undefined, teamId: string | null, authority?: DownloadAuthority, tx?: Prisma.TransactionClient,
) {
  if (!userId) return null;
  const owner = tx ? await loadJobOwnerSession(userId, teamId, tx) : await loadExecutionActor(userId, teamId);
  if (!owner || authority?.apiTokenId === undefined) return owner;
  const actor = await jobTokenSession(owner, authority.apiTokenId, "storage:write", {
    optional: authority.retryTaskId ? ["storage:manage-node", "storage:read"] : ["storage:manage-node"], db: tx,
  });
  if (actor && authority.retryTaskId && !sessionHasPermission(actor, "storage:read")) return null;
  return actor;
}

export async function loadDownloadTeamId(taskId: string): Promise<string | null> {
  const row = await prisma.downloadTask.findUnique({
    where: { id: taskId },
    select: { teamId: true },
  });
  return row?.teamId ?? null;
}

/* ── Shared server type ────────────────────────────────── */

export type DownloadServer = {
  teamId?: string | null;
  origin: string;
  agentStorageNodeId?: string;
  agentRootIdentity?: string;
  id: string;
  /** What a refusal calls it. */
  name?: string;
  host: string;
  port: number;
  username: string;
  /** With managementMode: an Agent-managed server runs the download through its Agent. */
  operatingSystem: string;
  managementMode: string;
  agentTokenHash?: string | null;
  connectionType: string;
  sshKeyId: string | null;
  password: string | null;
  hostKeySha256: string | null;
  storageNode?: { id: string; basePath: string | null } | null;
  sshKey?: { teamId?: string | null; privateKey: string; passphrase?: string } | null;
};

/** A download source (or one of its redirects) failed the public-address checks. */
export class DownloadSourceRejectedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "DownloadSourceRejectedError";
  }
}
