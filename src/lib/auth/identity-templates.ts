/**
 * Customer accounts and identity templates.
 *
 * A platform administrator (role `admin`) works across every customer. Every
 * other account belongs to exactly one customer (a `Team` row) and its
 * permissions come only from the identity template on that membership —
 * account roles and direct grants do not apply to customer accounts.
 * Which servers a customer account reaches is narrowed per server with
 * `UserServerAccess` rows (no row = all of the customer's servers).
 *
 * Client-safe: no database imports.
 */
import { ALL_PERMISSIONS, DEFAULT_ROLE_PERMISSIONS, type Permission, type RoleKey } from "./rbac";

/** Platform-wide powers: never part of an identity template. */
export const PLATFORM_ONLY_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  "ai:action:full-auto",
  "announcement:manage",
  "backup:create",
  "backup:read",
  "backup:restore",
  "role:manage",
  "team:manage",
  "user:manage",
]);

const PLATFORM_AI_OPS_PREFIX = "ai:ops:";

/** Everything an identity template may grant inside its customer. */
export const CUSTOMER_PERMISSIONS: Permission[] = ALL_PERMISSIONS.filter((permission) =>
  !PLATFORM_ONLY_PERMISSIONS.has(permission) && !permission.startsWith(PLATFORM_AI_OPS_PREFIX));

/** Every customer account may read its own customer and colleague directory. */
const CUSTOMER_BASE_PERMISSIONS: Permission[] = ["team:read", "user:read"];

const fromRole = (role: RoleKey) => normalizeIdentityPermissions(DEFAULT_ROLE_PERMISSIONS[role]);

export const BUILTIN_IDENTITY_TEMPLATES = [
  { id: "identity:customer_admin", key: "customer_admin", permissions: CUSTOMER_PERMISSIONS },
  { id: "identity:operator", key: "operator", permissions: fromRole("operator") },
  { id: "identity:viewer", key: "viewer", permissions: fromRole("viewer") },
  // Node management is a customer-administrator concern: `storage:manage-node`
  // also exempts an account from every path grant and quota, so the file
  // template must not carry it.
  { id: "identity:files", key: "files", permissions: fromRole("storage_manager").filter((permission) => permission !== "storage:manage-node") },
] as const;

/** Identity template assigned when none is chosen. */
export const DEFAULT_IDENTITY_TEMPLATE_ID = "identity:viewer";

function builtinIdentityTemplate(id: string) {
  return BUILTIN_IDENTITY_TEMPLATES.find((template) => template.id === id) ?? null;
}

/** Template permissions limited to what a customer account may hold, in canonical order. */
export function normalizeIdentityPermissions(raw: readonly string[]): Permission[] {
  const wanted = new Set(raw);
  return CUSTOMER_PERMISSIONS.filter((permission) => wanted.has(permission));
}

/** What a customer account may do with this template: read its customer and colleagues, and what the template grants. */
export function customerPermissions(templatePermissions: readonly string[]): Permission[] {
  return Array.from(new Set([...CUSTOMER_BASE_PERMISSIONS, ...normalizeIdentityPermissions(templatePermissions)]));
}

/** The rows that decide what an account is and may do; every reader fetches them and asks accountAccess. */
export type AccountRows = {
  /** The keys of its roles. Only `admin` decides anything: the keys of the old fixed roles grant nothing. */
  roleKeys: readonly string[];
  /** Its membership, unless the customer is archived. */
  liveMembership: { teamId: string; templatePermissions: readonly string[] } | null;
  /** The customer an administrator selected, unless it is archived. */
  liveSelectedTeamId: string | null;
};

/**
 * What an account is and may do:
 * - platform administrator: every permission, in the customer it selected or across all of them;
 * - customer account: base + identity template, in its customer;
 * - account without a live customer: nothing beyond reading its own profile.
 */
export function accountAccess(rows: AccountRows): { roles: RoleKey[]; currentTeamId: string | null; permissions: Permission[] } {
  if (rows.roleKeys.includes("admin")) return { roles: ["admin"], currentTeamId: rows.liveSelectedTeamId, permissions: [...ALL_PERMISSIONS] };
  const member = rows.liveMembership;
  return member
    ? { roles: [], currentTeamId: member.teamId, permissions: customerPermissions(member.templatePermissions) }
    : { roles: [], currentTeamId: null, permissions: ["user:read"] };
}

/** Built-in templates are named in the viewer's language; custom ones as typed. */
export function identityTemplateName(
  template: { id: string; name: string; isBuiltin: boolean },
  t: (key: string) => string,
): string {
  const builtin = template.isBuiltin ? builtinIdentityTemplate(template.id) : null;
  return builtin ? t(`identityTemplate.${builtin.key}.name`) : template.name;
}
