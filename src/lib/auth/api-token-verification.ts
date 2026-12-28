import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { isAllowedApiTokenScope } from "./api-token-scopes";
import { sessionHasPermission } from "./authorization";
import type { SessionPayload } from "./session";

export { ALLOWED_API_TOKEN_SCOPES, isAllowedApiTokenScope, tokenAllowsPermission } from "./api-token-scopes";

/** Check the live owner before stripping roles from the token session. Full automation itself is never a scope. */
export function tokenApprovalGrants(owner: SessionPayload) {
  return {
    canExecute: sessionHasPermission(owner, "command:execute"),
    canSkipApproval: sessionHasPermission(owner, "ai:action:full-auto"),
  };
}

export function hashApiToken(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Skip lastUsedAt writes when the token was already marked used within this window. */
const LAST_USED_AT_TOUCH_MIN_MS = 5 * 60 * 1000;

/** A token this hub issued, refused for a reason its owner can act on: what the token page shows of it, and why. */
export type RefusedApiToken = {
  tokenId: string;
  name: string;
  tokenPrefix: string;
  tokenSuffix: string;
  ownerId: string;
  ownerUsername: string | null;
  teamId: string | null;
  reason: "revoked" | "expired" | "owner_disabled";
};

/** `onRefused` hears of a token that exists but no longer works; a string that matches no token is not reported. */
export async function verifyApiToken(token: string, onRefused?: (refused: RefusedApiToken) => void) {
  const tokenHash = hashApiToken(token);
  const record = await prisma.apiToken.findUnique({
    where: { tokenHash },
    include: { creator: { select: { id: true, status: true, username: true } } },
  });
  if (!record) return null;
  const refuse = (reason: RefusedApiToken["reason"]) => {
    onRefused?.({
      tokenId: record.id, name: record.name, tokenPrefix: record.tokenPrefix, tokenSuffix: record.tokenSuffix,
      ownerId: record.createdBy, ownerUsername: record.creator?.username ?? null, teamId: record.teamId, reason,
    });
    return null;
  };
  // A token without a customer has been revoked (api_tokens_active_team_check).
  if (record.revokedAt || !record.teamId) return refuse("revoked");
  if (!record.creator || record.creator.status === "DISABLED") return refuse("owner_disabled");
  if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) return refuse("expired");
  const lastUsedMs = record.lastUsedAt?.getTime() ?? 0;
  if (Date.now() - lastUsedMs >= LAST_USED_AT_TOUCH_MIN_MS) {
    await prisma.apiToken.update({ where: { id: record.id }, data: { lastUsedAt: new Date() } });
  }
  // Only scopes this build still issues count: a row written before a scope was withdrawn (or edited directly in
  // the database) must not keep granting it. Issuance already validates through normalizeScopes.
  const scopes = record.scopes.filter(isAllowedApiTokenScope);
  return {
    userId: record.createdBy, teamId: record.teamId, scopes, tokenId: record.id,
    name: record.name, tokenPrefix: record.tokenPrefix, tokenSuffix: record.tokenSuffix,
    approvalMode: record.approvalMode ?? "high_risk",
  };
}
