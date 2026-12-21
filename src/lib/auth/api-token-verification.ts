import { createHash } from "node:crypto";
import type { Permission } from "./rbac";
import { prisma } from "@/lib/db";

// The command and task scopes serve the MCP endpoint for outside AI agents (src/lib/mcp): the bearer route policy
// opens no other state-changing route to a token, so a command scope cannot submit or cancel anything elsewhere.
export const ALLOWED_API_TOKEN_SCOPES = [
  "read",
  "server:read",
  "command:read",
  "command:create",
  "command:execute",
  "task:read",
  "storage:read",
  "storage:write",
  "storage:delete",
  "health:read",
  "status:read",
  "image:read",
  "image:write",
] as const;
const ALLOWED_API_TOKEN_SCOPE_SET = new Set<string>(ALLOWED_API_TOKEN_SCOPES);

export function isAllowedApiTokenScope(scope: string) {
  return ALLOWED_API_TOKEN_SCOPE_SET.has(scope);
}

export function hashApiToken(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function tokenAllowsPermission(
  scopes: string[],
  permission: Permission,
): boolean {
  return (
    scopes.includes(permission) ||
    (permission.endsWith(":read") && scopes.includes("read"))
  );
}

/** Skip lastUsedAt writes when the token was already marked used within this window. */
const LAST_USED_AT_TOUCH_MIN_MS = 5 * 60 * 1000;

export async function verifyApiToken(token: string) {
  const tokenHash = hashApiToken(token);
  const record = await prisma.apiToken.findUnique({
    where: { tokenHash },
    include: { creator: { select: { id: true, status: true } } },
  });
  if (!record || record.revokedAt || !record.teamId) return null;
  if (!record.creator || record.creator.status === "DISABLED") return null;
  if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) return null;
  const lastUsedMs = record.lastUsedAt?.getTime() ?? 0;
  if (Date.now() - lastUsedMs >= LAST_USED_AT_TOUCH_MIN_MS) {
    await prisma.apiToken.update({ where: { id: record.id }, data: { lastUsedAt: new Date() } });
  }
  // Only scopes this build still issues count: a row written before a scope was withdrawn (or edited directly in
  // the database) must not keep granting it. Issuance already validates through normalizeScopes.
  const scopes = record.scopes.filter(isAllowedApiTokenScope);
  return { userId: record.createdBy, teamId: record.teamId, scopes, tokenId: record.id };
}
