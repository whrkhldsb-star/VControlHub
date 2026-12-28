import type { Permission } from "./rbac";

/** Routes that admit signed-in people first and decide what to show or change inside the handler. */
export const tokenRoutePermissions = {
  "/api/alert-incidents": ["notification:manage"],
  "/api/announcements": ["user:read"],
  "/api/dashboard/analytics": ["server:read", "health:read", "storage:read", "audit:read", "image:read"],
  "/api/notifications": ["notification:manage"],
  "/api/search": ["server:read", "playbook:read", "docker:manage"],
  "/api/servers/operation-targets": ["server:read"],
} satisfies Record<string, Permission[]>;
