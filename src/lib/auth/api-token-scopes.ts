import type { Permission } from "./rbac";
import type { ApprovalPolicyMode } from "@/lib/settings/command-policy";

/** Grants that can be delegated to a personal token, still limited by its owner's live permissions. */
export const ALLOWED_API_TOKEN_SCOPES = [
  "read",
  "server:read",
  "server:write",
  "server:ssh",
  "command:read",
  "command:create",
  "command:execute",
  "task:read",
  "docker:manage",
  "deploy:read",
  "deploy:run",
  "playbook:read",
  "playbook:manage",
  "snippet:manage",
  "storage:read",
  "storage:write",
  "storage:delete",
  "storage:manage-node",
  "share:read",
  "share:create",
  "share:manage",
  "image:read",
  "image:write",
  "media:manage",
  "health:read",
  "audit:read",
  "cost:read",
  "cost:manage",
  "notification:manage",
  "team:read",
  "user:read",
  "ticket:read",
  "ticket:create",
  "ticket:manage",
] as const satisfies readonly ("read" | Permission)[];

const ALLOWED_API_TOKEN_SCOPE_SET = new Set<string>(ALLOWED_API_TOKEN_SCOPES);

export function isAllowedApiTokenScope(scope: string): scope is typeof ALLOWED_API_TOKEN_SCOPES[number] {
  return ALLOWED_API_TOKEN_SCOPE_SET.has(scope);
}

/** The read shorthand covers delegated reads only, even when a new permission ends in :read. */
export function tokenAllowsPermission(scopes: readonly string[], permission: Permission): boolean {
  return isAllowedApiTokenScope(permission) &&
    (scopes.includes(permission) || (permission.endsWith(":read") && scopes.includes("read")));
}

/** The same command policy for the token inventory and a newly authenticated operation. */
export function effectiveTokenApprovalMode(
  token: { scopes: readonly string[]; approvalMode: ApprovalPolicyMode },
  owner: { canExecute: boolean; canSkipApproval: boolean },
): ApprovalPolicyMode {
  if (!owner.canExecute || !token.scopes.includes("command:execute")) return "always";
  if (token.approvalMode === "never" && !owner.canSkipApproval) return "high_risk";
  return token.approvalMode;
}
