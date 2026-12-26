import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";

/** Keys match the public query parameter. Health readers can see aggregate trends without server inventory access. */
export function dashboardAnalyticsAccess(session: SessionPayload) {
  return {
    servers: sessionHasPermission(session, "server:read") || sessionHasPermission(session, "health:read"),
    downloads: sessionHasPermission(session, "storage:read"),
    audit: sessionHasPermission(session, "audit:read"),
    "image-bed": sessionHasPermission(session, "image:read"),
  };
}
