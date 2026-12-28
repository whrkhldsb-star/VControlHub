import { sessionHasPermission } from "@/lib/auth/authorization";
import { isAllowedApiTokenScope } from "@/lib/auth/api-token-scopes";
import type { SessionPayload } from "@/lib/auth/session";

export function apiTokenScopeAllowedForSession(
  scope: string,
  session: SessionPayload,
): boolean {
  return isAllowedApiTokenScope(scope) && (scope === "read" || sessionHasPermission(session, scope));
}
