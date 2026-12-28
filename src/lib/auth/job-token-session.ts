import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { effectiveTokenApprovalMode, tokenAllowsPermission } from "./api-token-scopes";
import { tokenApprovalGrants } from "./api-token-verification";
import { sessionHasPermission } from "./authorization";
import type { Permission } from "./rbac";
import type { SessionPayload } from "./session";

type JobTokenOptions = {
  optional?: Permission[];
  requireUnattended?: boolean;
  db?: Pick<Prisma.TransactionClient, "apiToken">;
};

/** Recheck the credential that queued a write, after loading its owner's current session in the job's customer. */
export async function jobTokenSession(
  owner: SessionPayload,
  tokenId: unknown,
  required: Permission,
  { optional = [], requireUnattended = false, db = prisma }: JobTokenOptions = {},
): Promise<SessionPayload | null> {
  if (typeof tokenId !== "string" || !tokenId || !owner.currentTeamId || !sessionHasPermission(owner, required)) return null;
  const token = await db.apiToken.findFirst({
    where: {
      id: tokenId, createdBy: owner.userId, teamId: owner.currentTeamId, revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      scopes: { has: required },
    },
    select: { scopes: true, approvalMode: true },
  });
  if (!token || !tokenAllowsPermission(token.scopes, required)) return null;
  if (required === "command:execute" && token.approvalMode === "always") return null;
  if (requireUnattended && effectiveTokenApprovalMode(token, tokenApprovalGrants(owner)) !== "never") return null;
  const extra = optional.filter(permission => tokenAllowsPermission(token.scopes, permission) && sessionHasPermission(owner, permission));
  return { ...owner, roles: [], permissions: [required, ...extra] };
}
