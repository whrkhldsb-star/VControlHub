/**
 * Where a personal API token (`Authorization: Bearer whr_…`) may be used.
 *
 * Shared by the proxy (which lets such requests through without a session cookie or CSRF token) and by the
 * route-level bearer authenticator. A write must match a reviewed method and path. Its handler still enforces
 * the intersection of scopes and live permissions. WebDAV and MCP authenticate each operation themselves.
 *
 * Keep this module free of imports: the proxy bundles it.
 */

const SAFE_BEARER_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** PATCH actions a token may request on a remote quick service. Credential actions require a browser session. */
export const TOKEN_QUICK_SERVICE_ACTIONS = ["start", "stop", "sync", "update"] as const;

// A static Next.js route takes precedence over a sibling [id], even when it supports no bearer writes.
const writes: Record<string, string[]> = {
  "/api/mcp": ["POST"],
  "/api/commands": ["POST", "PATCH"],
  "/api/commands/preview": ["POST"],
  "/api/scheduled-tasks": ["POST", "PATCH", "DELETE"],
  "/api/command-templates": ["POST", "PATCH", "DELETE"],
  "/api/deployments": ["POST"],
  "/api/deployments/preview": ["POST"],
  "/api/deployments/[id]/rollback": ["POST"],
  "/api/playbooks": ["POST"],
  "/api/playbooks/[id]": ["PATCH", "DELETE"],
  "/api/servers/[id]/services": ["POST"],
  "/api/servers/[id]/services/watches": ["POST", "DELETE"],
  "/api/servers/[id]/windows-account": ["POST"],
  "/api/servers/[id]/detect-os": ["POST"],
  "/api/servers/[id]/toggle": ["POST"],
  "/api/servers/batch-disable": ["POST"],
  "/api/servers/[id]/vps-backup/schedules": ["POST"],
  "/api/servers/[id]/vps-backup/schedules/[scheduleId]": ["PATCH", "DELETE"],
  "/api/servers/[id]/vps-backup/records": ["POST"],
  "/api/servers/[id]/vps-backup/records/[recordId]": ["DELETE"],
  "/api/servers/[id]/vps-backup/records/[recordId]/retry": ["POST"],
  "/api/servers/[id]/sftp/list": ["POST"],
  "/api/servers/[id]/sftp/mkdir": ["POST"],
  "/api/servers/[id]/sftp/upload": ["POST"],
  "/api/servers/[id]/sftp/rename": ["POST"],
  "/api/servers/[id]/sftp/delete": ["DELETE"],
  "/api/docker/compose": ["POST"],
  "/api/docker/containers": ["POST"],
  "/api/docker/resources": ["POST"],
  "/api/quick-services": ["POST"],
  "/api/quick-services/check-port": [],
  "/api/quick-services/job-states": ["POST"],
  "/api/quick-services/[slug]": ["PATCH", "DELETE"],
  "/api/downloads": ["POST", "PATCH", "DELETE"],
  "/api/files/[id]": ["PATCH", "DELETE"],
  "/api/files/[id]/versions": ["POST"],
  "/api/files/[id]/versions/[versionId]/restore": ["POST"],
  "/api/files/archive-list": [],
  "/api/files/compress": ["POST"],
  "/api/files/destinations": [],
  "/api/files/editable/[id]": ["PUT"],
  "/api/files/extract": ["POST"],
  "/api/files/folders": ["POST"],
  "/api/files/list": [],
  "/api/files/operations": ["POST"],
  "/api/files/preferences": [],
  "/api/files/recycle-bin": ["DELETE"],
  "/api/files/recycle-bin/[id]": ["POST", "DELETE"],
  "/api/files/reindex": [],
  "/api/files/search-content": [],
  "/api/images/[id]": ["DELETE"],
  "/api/images/batch": ["POST"],
  "/api/images/list": [],
  "/api/images/stats": [],
  "/api/images/publish-from-storage": ["POST"],
  "/api/images/upload": ["POST"],
  "/api/images/upload/init": ["POST"],
  "/api/images/upload/[id]": ["DELETE"],
  "/api/images/upload/[id]/chunk": ["PUT"],
  "/api/images/upload/[id]/complete": ["POST"],
  "/api/media": ["POST"],
  "/api/media/[id]": ["PATCH"],
  "/api/storage/local": ["POST"],
  "/api/storage/nodes": ["POST"],
  "/api/storage/nodes/[id]": ["PATCH", "DELETE"],
  "/api/storage/nodes/[id]/health": ["POST"],
  "/api/storage/sftp-ops": ["POST"],
  "/api/storage/sftp-stale-inventory": ["POST"],
  "/api/storage/sftp-sync": ["POST"],
  "/api/storage/upload/init": ["POST"],
  "/api/storage/upload/[id]/complete": ["POST"],
  "/api/share-links": ["POST", "PATCH", "DELETE"],
  "/api/sync-jobs": ["POST"],
  "/api/sync-jobs/[id]": ["PATCH", "DELETE"],
  "/api/sync-jobs/[id]/run": ["POST"],
  "/api/alert-incidents": ["POST"],
  // PUT immediately evaluates active rules and can run an attached playbook.
  "/api/alert-rules": ["POST", "PATCH", "DELETE"],
  "/api/notifications": ["PATCH", "DELETE"],
  "/api/cost/entries": ["POST"],
  "/api/cost/entries/[id]": ["PATCH", "DELETE"],
  "/api/cost/budgets": ["POST"],
  "/api/cost/budgets/check": ["POST"],
  "/api/cost/budgets/[id]": ["PATCH", "DELETE"],
  "/api/cost/snapshots": ["POST"],
  "/api/cost/billing-accounts/[id]/sync": ["POST"],
  "/api/snippets": ["POST", "PATCH", "DELETE"],
  "/api/tickets": ["POST", "PATCH"],
  "/api/tickets/[id]": ["POST", "PATCH"],
  "/api/tickets/[id]/timeline": ["POST"],
  "/api/tickets/sla/escalate": ["POST"],
  "/api/itsm/events": ["POST"],
};

const dynamicWrites = Object.entries(writes)
  .filter(([path]) => path.includes("["))
  .map(([path, methods]) => ({
    pattern: new RegExp("^" + path.replace(/\[\w+\]/g, "[a-zA-Z0-9_-]+") + "$"),
    methods,
  }));

/** Remote Docker mutations act directly and have no pending-approval queue. */
export function requiresUnattendedToken(pathname: string, method: string): boolean {
  if (SAFE_BEARER_METHODS.has(method.toUpperCase())) return false;
  return pathname.startsWith("/api/docker/") || pathname === "/api/quick-services"
    || (pathname.startsWith("/api/quick-services/") && pathname !== "/api/quick-services/job-states");
}

/** Whether a route accepts an API token for this method (and so may be reached without a session cookie). */
export function canRouteValidateBearerToken(pathname: string, method: string): boolean {
  const normalizedMethod = method.toUpperCase();
  if (pathname.startsWith("/api/") && SAFE_BEARER_METHODS.has(normalizedMethod)) {
    return true;
  }
  if (pathname.startsWith("/api/webdav/")) {
    return true;
  }
  if (Object.hasOwn(writes, pathname)) return writes[pathname]!.includes(normalizedMethod);
  return dynamicWrites.some(({ methods, pattern }) => methods.includes(normalizedMethod) && pattern.test(pathname));
}
