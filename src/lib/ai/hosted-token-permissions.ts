import type { Permission } from "@/lib/auth/rbac";

/** The bearer guard intersects these with both the token scopes and its owner's live grants. */
export const hostedTokenPermissions: Permission[] = [
  "ai:action:approve", "server:read", "server:ssh", "command:read", "command:create",
  "command:approve", "command:execute", "playbook:run", "health:read",
];
