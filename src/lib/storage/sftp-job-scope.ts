import type { Job } from "@prisma/client";
import { z } from "zod";

import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { prisma } from "@/lib/db";
import { verifiedBearerTokenId } from "@/lib/auth/bearer-token";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { ForbiddenError } from "@/lib/errors";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";

export const SFTP_SYNC_JOB_TYPE = "storage.sftp-sync";
export const SFTP_STALE_INVENTORY_JOB_TYPE = "storage.sftp-stale-inventory";

export type SftpJob = Pick<Job, "id" | "payload" | "createdBy" | "teamId">;
type SftpPermission = "storage:write" | "storage:manage-node";
type Target = { id: string; teamId: string | null };

const teamIdSchema = z.string().min(1).nullable();
const scopeSchema = z.object({
  userId: z.string().min(1),
  teamId: teamIdSchema,
  apiTokenId: z.string().min(1).nullable(),
  targetTeams: z.record(z.string(), teamIdSchema),
});

export function sftpJobScope(session: SessionPayload, nodes: Target[]) {
  return {
    userId: session.userId,
    apiTokenId: verifiedBearerTokenId(session),
    teamId: session.currentTeamId ?? null,
    targetTeams: Object.fromEntries(nodes.map(node => [node.id, node.teamId])),
  };
}

function invalidScope(): never {
  throw new ForbiddenError(encodeStructuredMessage({ code: "backend.storage.sftpJobScopeInvalid" }));
}

export function readSftpJobScope(job: SftpJob, nodeIds: string[] | undefined, permission: SftpPermission) {
  if (!job.createdBy || !nodeIds) return invalidScope();
  // A job queued without its requester's scope cannot be checked against current grants: it fails and asks for
  // the job to be submitted again.
  const parsed = scopeSchema.safeParse(job.payload);
  if (!parsed.success) return invalidScope();
  const scope = parsed.data;
  const validTargets = nodeIds.every(id =>
    Object.hasOwn(scope.targetTeams, id) && (scope.teamId === null || scope.teamId === scope.targetTeams[id])
  );
  // The sync route records the target's customer on the job row when a
  // platform admin selected all customers. The payload preserves that view.
  const syncNodeId = permission === "storage:write" ? nodeIds[0] : undefined;
  const jobTeamId = scope.teamId ?? (syncNodeId ? scope.targetTeams[syncNodeId] : null);
  if (scope.userId !== job.createdBy || jobTeamId !== job.teamId ||
      Object.keys(scope.targetTeams).length !== nodeIds.length || !validTargets) {
    return invalidScope();
  }
  return { ...scope, permission };
}

export async function requireSftpJobActor(scope: ReturnType<typeof readSftpJobScope>) {
  const { permission } = scope;
  const actor = await loadJobOwnerSession(scope.userId, scope.teamId);
  if (!actor || actor.currentTeamId !== scope.teamId || (scope.teamId === null && !seesAllCustomers(actor))) {
    throw new ForbiddenError(encodeStructuredMessage({ code: "backend.execution.ownerInactive" }));
  }
  if (!sessionHasPermission(actor, permission)) throw new ForbiddenError(encodeStructuredMessage({ code: "backend.execution.permissionRevoked" }));
  if (!scope.apiTokenId) return actor;
  if (!scope.teamId) throw new ForbiddenError(encodeStructuredMessage({ code: "api.auth.invalidToken" }));
  const token = await prisma.apiToken.findFirst({
    where: {
      id: scope.apiTokenId, createdBy: scope.userId, teamId: scope.teamId, revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      scopes: { has: permission },
    },
    select: { id: true },
  });
  if (!token) throw new ForbiddenError(encodeStructuredMessage({ code: "api.auth.invalidToken" }));
  // The bearer guard limits the request to its declared permission; keep
  // the owner's admin or node-manager role from bypassing path grants here.
  return { ...actor, roles: [], permissions: [permission] };
}

export function assertSftpJobTargets(targetTeams: Record<string, string | null>, nodes: Target[]) {
  if (nodes.length !== Object.keys(targetTeams).length || nodes.some(node => targetTeams[node.id] !== node.teamId)) {
    throw new ForbiddenError(encodeStructuredMessage({ code: "backend.storage.sftpJobTargetChanged" }));
  }
}
