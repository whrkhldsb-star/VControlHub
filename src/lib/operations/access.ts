import type { BearerOperation } from "@/lib/auth/bearer-token";
import type { Permission } from "@/lib/auth/rbac";

type Guard = ({ permission: Permission } | { permissions: Permission[] }) & { optionalTokenPermissions?: Permission[] };

/** Literal guard options are also read by the route catalog. Each route still enforces its resource scope. */
export const serverRead = { permission: "server:read" } satisfies Guard;
export const serverStatusRead = { permission: "server:read", optionalTokenPermissions: ["command:read"] } satisfies Guard;
// The service domain also checks command:read before reading a log. Include it in discovery and dispatch.
export const serviceLogGrants = ["command:read"] satisfies Permission[];
export const serviceLogRead = { permission: "server:read", optionalTokenPermissions: serviceLogGrants } satisfies Guard;
export const diagnosisRead = {
  permission: "server:read", optionalTokenPermissions: ["deploy:read", "notification:manage", "command:read", "docker:manage"],
} satisfies Guard;
export const commandSubmit = { permission: "command:create", optionalTokenPermissions: ["command:execute"] } satisfies Guard;
export const commandPreview = {
  permission: "command:create", optionalTokenPermissions: ["command:execute", "command:approve", "server:read", "user:manage"],
} satisfies Guard;
export const commandRead = { permission: "command:read", optionalTokenPermissions: ["server:read", "command:approve"] } satisfies Guard;
export const commandCancel = {
  permissions: ["command:execute", "command:create"], optionalTokenPermissions: ["command:approve"],
} satisfies Guard;
export const taskRead = {
  permission: "task:read",
  optionalTokenPermissions: [
    "storage:read", "server:ssh", "storage:manage-node", "command:read", "command:approve",
    "server:read", "deploy:read", "backup:read", "team:manage",
  ],
} satisfies Guard;

export function bearerAccess(guard: Guard, readOnly: boolean): BearerOperation {
  return {
    required: "permission" in guard ? [guard.permission] : guard.permissions,
    optional: guard.optionalTokenPermissions,
    readOnly,
  };
}
