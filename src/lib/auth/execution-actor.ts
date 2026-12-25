import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { Permission } from "@/lib/auth/rbac";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";

type CheckStorageWrite = (input: {
  session: SessionPayload;
  storageNodeId: string;
  relativePath: string;
  operation: "write";
}) => Promise<{ allowed: boolean }>;

type ExecutionInput = {
  actor?: SessionPayload | null;
  createdBy: string | null | undefined;
  teamId: string | null | undefined;
  permission: Permission;
  serverIds: string[];
  /** A storage path the work writes to: the owner's path grants must still allow it. */
  writesTo?: { storageNodeId: string; relativePath: string };
};

/** The creator's current session for the job's customer; null once it may no longer act. */
export async function loadExecutionActor(createdBy: string | null | undefined, teamId: string | null | undefined) {
  return createdBy ? loadJobOwnerSession(createdBy, teamId) : null;
}

/**
 * Background work (a scheduled sync, a queued download) acts with the rights
 * its owner has now, not the ones they had when they created it: a disabled
 * account, a revoked permission, or a server that was disabled or moved to
 * another customer stops it before the platform's credentials are used.
 *
 * `actor` is the person running it now (a manual run) or the creator already
 * loaded with loadExecutionActor (null: inactive); left out, the creator's
 * current session for the job's customer is loaded here.
 * Returns a stored reason why the work must not run, or null when it may.
 */
export function executionRefusal(input: ExecutionInput & { writesTo?: never }): Promise<string | null>;
export function executionRefusal(input: ExecutionInput, checkStorageWrite: CheckStorageWrite): Promise<string | null>;
export async function executionRefusal(input: ExecutionInput, checkStorageWrite?: CheckStorageWrite): Promise<string | null> {
  const actor = input.actor === undefined ? await loadExecutionActor(input.createdBy, input.teamId) : input.actor;
  if (!actor) return encodeStructuredMessage({ code: "backend.execution.ownerInactive" });
  if (!sessionHasPermission(actor, input.permission)) return encodeStructuredMessage({ code: "backend.execution.permissionRevoked" });
  const serverIds = Array.from(new Set(input.serverIds.filter(Boolean)));
  const usable = await prisma.server.count({
    where: { id: { in: serverIds }, enabled: true, ...serverTeamWhere(actor, "connect") },
  });
  if (usable !== serverIds.length) return encodeStructuredMessage({ code: "backend.execution.serverUnavailable" });
  if (input.writesTo) {
    const access = await checkStorageWrite?.({ session: actor, ...input.writesTo, operation: "write" });
    if (!access?.allowed) return encodeStructuredMessage({ code: "backend.execution.storageRevoked" });
  }
  return null;
}
