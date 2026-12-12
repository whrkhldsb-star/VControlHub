import { sessionHasPermission } from "@/lib/auth/authorization";
import { PERMISSIONS, type Permission } from "@/lib/auth/rbac";
import type { SessionPayload } from "@/lib/auth/session";

export { tokenAllowsPermission } from "@/lib/auth/api-token-verification";
export { loadApiTokenOwnerSession, loadJobOwnerSession } from "@/lib/auth/owner-session";

const PUBLIC_TOKEN_SCOPES = new Set(["status:read"]);
const PERMISSION_SET = new Set<string>(PERMISSIONS);

export function apiTokenScopeAllowedForSession(
	scope: string,
	session: SessionPayload,
): boolean {
	if (scope === "read") {
		return true;
	}
	if (PUBLIC_TOKEN_SCOPES.has(scope)) {
		return true;
	}
	if (!PERMISSION_SET.has(scope)) {
		return false;
	}
	return sessionHasPermission(session, scope as Permission);
}
