import { ALLOWED_API_TOKEN_SCOPES, tokenAllowsPermission } from "@/lib/auth/api-token-scopes";
import { canRouteValidateBearerToken, requiresUnattendedToken } from "@/lib/auth/bearer-route-policy";
import { CUSTOMER_PERMISSIONS } from "@/lib/auth/identity-templates";
import { tokenRoutePermissions } from "@/lib/auth/token-route-permissions";
import { serviceLogGrants } from "@/lib/operations/access";

export type TokenOperation = {
  path: string;
  method: string;
  /** Each group requires one matching scope. Resource checks still run against the owner's live permissions. */
  scopeGroups: string[][];
  requiresUnattended?: true;
};

type CatalogRoute = {
  path: string;
  methods: string[];
  guardMode: string;
  methodPermissionGroups: Partial<Record<string, string[][]>>;
};

// These handlers check additional permissions inside a domain service, outside the route scanner's view.
const additionalPermissions: Record<string, string[]> = {
  "GET /api/servers/[id]/services/log": serviceLogGrants,
  "GET /api/servers/operation-targets": ["deploy:run", "command:create", "server:write"],
  "POST /api/scheduled-tasks": ["command:read"],
  "PATCH /api/scheduled-tasks": ["command:read"],
  "DELETE /api/scheduled-tasks": ["command:read"],
  "DELETE /api/downloads": ["storage:delete"],
  "PATCH /api/files/[id]": ["storage:read"],
  "POST /api/files/[id]/versions/[versionId]/restore": ["storage:read"],
  "POST /api/files/compress": ["storage:read"],
  "POST /api/files/extract": ["storage:read"],
  "POST /api/files/operations": ["storage:read", "storage:delete"],
  "POST /api/media": ["storage:read"],
  "PATCH /api/media/[id]": ["storage:read"],
  "POST /api/sync-jobs": ["storage:read", "server:ssh"],
  "PATCH /api/sync-jobs/[id]": ["storage:read", "server:ssh"],
  "DELETE /api/sync-jobs/[id]": ["storage:read", "server:ssh"],
  "POST /api/sync-jobs/[id]/run": ["storage:read", "server:ssh"],
  "POST /api/images/publish-from-storage": ["storage:read"],
  "POST /api/share-links": ["storage:read"],
};

function scopeGroupsFor(route: CatalogRoute, method: string): string[][] {
  const { path } = route;
  if (route.guardMode !== "withApiRoute" && path !== "/api/servers/[id]/sftp/upload") return [];
  if (!canRouteValidateBearerToken(path, method)) return [];
  // These readers additionally require a platform role. Token sessions carry customer permissions only.
  if (path.startsWith("/api/admin/") || path.startsWith("/api/ai/ops/") || path.startsWith("/api/monitoring/")
    || path === "/api/system-health" || path === "/api/alert-rules/channels" || path === "/api/traffic/summary") return [];
  const groups = [...(route.methodPermissionGroups[method] ?? [])];
  // ?job=1 reads a scan's status under media:manage. Other queries list files under storage:read.
  if (path === "/api/media" && method === "GET") groups[0] = ["storage:read", "media:manage"];
  // A purge preview uses share:manage while listing links uses share:read.
  if (path === "/api/share-links" && method === "GET") groups[0] = ["share:read", "share:manage"];
  if (path === "/api/images/[id]/file") groups.push(["image:read"]);
  if (Object.hasOwn(tokenRoutePermissions, path)) groups.push(tokenRoutePermissions[path as keyof typeof tokenRoutePermissions]);
  if (!groups.length) return [];
  const additional = additionalPermissions[method + " " + path];
  if (additional) groups.push(additional);
  if (requiresUnattendedToken(path, method)) groups.push(["command:execute"]);
  const readOnly = ["GET", "HEAD", "OPTIONS"].includes(method);
  // A read grant may be an additional check on a write (e.g. the source of a share), never its primary grant.
  const scopes = groups.map((group, index) => ALLOWED_API_TOKEN_SCOPES.filter(scope =>
    CUSTOMER_PERMISSIONS.some(permission => group.includes(permission)
      && (readOnly || index > 0 || !permission.endsWith(":read")) && tokenAllowsPermission([scope], permission))
  ));
  return scopes.every(group => group.length) ? scopes : [];
}

/** REST operations only. MCP authenticates each tool and WebDAV each verb, including method overrides. */
export function tokenOperationsFor(routes: CatalogRoute[]): TokenOperation[] {
  const operations: TokenOperation[] = [];
  for (const route of routes) {
    for (const method of route.methods) {
      const scopeGroups = scopeGroupsFor(route, method);
      if (!scopeGroups.length) continue;
      operations.push({
        path: route.path, method, scopeGroups,
        ...(requiresUnattendedToken(route.path, method) && { requiresUnattended: true }),
      });
    }
  }
  return operations;
}
