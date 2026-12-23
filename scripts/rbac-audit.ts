/**
 * scripts/rbac-audit.ts
 *
 * Static RBAC drift analyzer for VControlHub. Cross-references four
 * sources of truth for the permission system and reports inconsistencies:
 *
 *   1. `src/lib/auth/rbac.ts` — the canonical `PERMISSIONS` tuple and
 *      the `DEFAULT_ROLE_PERMISSIONS` role-to-permission map.
 *   2. `src/generated/route-catalog.json` — the per-API-route and per-page
 *      `declaredPermissions` arrays (produced by `npm run route:catalog`).
 *   3. `src/app/**\/*.{ts,tsx}` — actual `sessionHasPermission(...)` and
 *      `requirePermission(...)` call sites, the real enforcement points, and
 *      the permissions each exported HTTP method enforces
 *      (`scripts/lib/route-method-permissions.ts`).
 *   4. `src/app/**\/page.tsx` — page-level permission gating declarations
 *      via the per-page module metadata (if any).
 *
 * Drift categories emitted (with a stable `code` string for CI gates):
 *   - `perm-not-in-list`        — a permission string used in code/catalog
 *                                 is missing from the `PERMISSIONS` tuple.
 *   - `perm-without-role`       — `PERMISSIONS` declares X but no role
 *                                 grants X (admin is excluded; it always
 *                                 gets every permission).
 *   - `role-grants-unknown`     — a role grants a permission not present
 *                                 in `PERMISSIONS` (likely typo / dead).
 *   - `api-no-declared-perm`    — an exported method enforces no permission and
 *                                 has no exemption, even when other methods do.
 *   - `exempt-route-missing`    — an exempt route or method disappeared.
 *   - `exempt-route-has-perm`   — a permission supersedes an exemption.
 *   - `api-decl-perm-unused`    — `declaredPermissions` lists X but the route
 *                                 handler never enforces it (via `requirePermission(X)`
 *                                 or `withApiRoute(..., { permission: X }, ...)`).
 *   - `api-route-missing`       — reserved: a `requirePermission` call in a
 *                                 path the route catalog does not list. No
 *                                 check produces it yet (the count in the
 *                                 report is always 0); a route file missing
 *                                 from the catalog is caught by `route:verify`.
 *   - `page-button-perm-unused` — a `sessionHasPermission("X")` call in
 *                                 a page never gates a visible button
 *                                 (`X` is only "set" but never read). The
 *                                 script emits this as a soft signal: the
 *                                 `canX` variable must be referenced.
 *
 * Output:
 *   - JSON report to `docs/rbac-audit.json` (machine-readable).
 *   - Markdown report to `docs/rbac-audit.md` (human-readable).
 *   - Stdout summary: perm count, role count, drift count by category.
 *   - Exit code 1 when any BLOCKING drift is found (every code except the
 *     soft `page-button-perm-unused` signal), 0 otherwise. Intentionally
 *     public routes are reviewed exceptions in the api-no-declared-perm
 *     allowlist below, not ignored drift.
 *
 * Run: `npx tsx scripts/rbac-audit.ts [--no-write] [--report-only]`
 *   --no-write     do not rewrite docs/rbac-audit.{json,md} (CI / local gate)
 *   --report-only  always exit 0 (the former informational behaviour)
 */
import {
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { RouteMethodAnalyzer } from "./lib/route-method-permissions";

const ROOT = process.cwd();
const SCAN_DIRS = ["src/app", "src/components"];
const RBAC_PATH = "src/lib/auth/rbac.ts";
const CATALOG_PATH = "src/generated/route-catalog.json";
const REPORT_JSON_PATH = "docs/rbac-audit.json";
const REPORT_MD_PATH = "docs/rbac-audit.md";
const SKIP_DIR_NAMES = new Set([
  "__tests__",
  "node_modules",
  ".next",
  "dist",
]);

export type RoleKey = "admin" | "operator" | "viewer" | "storage_manager";

export interface RouteCatalog {
  generatedAt: string;
  summary: {
    pages: number;
    apiRoutes: number;
    permissionsDefined: number;
  };
  apiRoutes: Array<{
    path: string;
    file: string;
    methods: string[];
    declaredPermissions: string[];
    methodPermissions?: Partial<Record<string, string[]>>;
  }>;
  pages: Array<{
    path: string;
    file: string;
    inSidebarMain: boolean;
    inSidebarSystem: boolean;
    declaredPermissions: string[];
  }>;
  permissions: string[];
}

export interface PermissionUsage {
  permission: string;
  files: Array<{ path: string; line: number }>;
  pages: string[];
  apiRoutes: string[];
  grantedToRoles: RoleKey[];
}

export interface Drift {
  code:
    | "perm-not-in-list"
    | "perm-without-role"
    | "role-grants-unknown"
    | "api-no-declared-perm"
    | "exempt-route-missing"
    | "exempt-route-has-perm"
    | "api-decl-perm-unused"
    | "api-route-missing"
    | "page-button-perm-unused";
  severity: "high" | "medium" | "low";
  message: string;
  context?: Record<string, unknown>;
}

export interface AuditReport {
  generatedAt: string;
  summary: {
    permissionsInList: number;
    rolesDefined: number;
    apiRoutesAudited: number;
    pagesAudited: number;
    callSitesAudited: number;
    driftCount: number;
    driftByCode: Record<Drift["code"], number>;
  };
  permissions: PermissionUsage[];
  drifts: Drift[];
}

// ─── File collection ───────────────────────────────────────────────────────

export function collectSourceFiles(): string[] {
  const out: string[] = [];
  for (const dir of SCAN_DIRS) {
    walk(dir, out);
  }
  return out;
}

export function walk(dir: string, out: string[]): void {
  const abs = resolve(ROOT, dir);
  if (!existsSync(abs)) return;
  const stat = statSync(abs);
  if (!stat.isDirectory()) return;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      walk(join(dir, entry.name), out);
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      // Keep forward slashes on every OS: downstream checks compare
      // "/route.ts"-style suffixes and the committed audit JSON uses POSIX paths.
      out.push(join(dir, entry.name).split('\\').join('/'));
    }
  }
}

// ─── rbac.ts parser ────────────────────────────────────────────────────────

export function loadRbac(): {
  permissions: string[];
  roleMap: Record<RoleKey, string[]>;
} {
  const text = readFileSync(resolve(ROOT, RBAC_PATH), "utf8");

  // PERMISSIONS tuple: extract every "<word>:<word>" string literal inside
  // the `export const PERMISSIONS = [ ... ] as const;` block. We slice
  // between the first `[` and the matching `] as const;`.
  const startIdx = text.indexOf("export const PERMISSIONS");
  if (startIdx < 0) {
    throw new Error(`Could not find PERMISSIONS export in ${RBAC_PATH}`);
  }
  const openBracket = text.indexOf("[", startIdx);
  const closeIdx = text.indexOf("] as const;", openBracket);
  if (openBracket < 0 || closeIdx < 0) {
    throw new Error(
      `Could not bracket PERMISSIONS block in ${RBAC_PATH}`,
    );
  }
  const permsBlock = text.slice(openBracket, closeIdx);
  // Match permission literals like "announcement:manage", "api-token:manage",
  // "ai:action:approve", "storage:manage-node". Each segment allows
  // lowercase letters, digits, underscores, and hyphens; we permit 1+
  // segments separated by `:`.
  const permRegex = /"([a-z][a-z0-9_-]*(?::[a-z0-9_-]+)+)"/g;
  const permissions: string[] = [];
  for (const m of permsBlock.matchAll(permRegex)) {
    permissions.push(m[1]!);
  }

  // DEFAULT_ROLE_PERMISSIONS: extract the role block as a literal string
  // and decode it. The admin role uses `admin: ALL_PERMISSIONS,` (a
  // reference to the spread of the PERMISSIONS tuple) while other roles
  // use a string array literal. We handle both shapes.
  const roleKeys: RoleKey[] = ["admin", "operator", "viewer", "storage_manager"];
  const roleMap: Record<RoleKey, string[]> = {
    admin: [...permissions], // admin implicitly gets all permissions
    operator: [],
    viewer: [],
    storage_manager: [],
  };

  for (const role of roleKeys) {
    if (role === "admin") continue; // handled above
    const roleHeaderRe = new RegExp(`\\b${role}\\s*:\\s*\\[`, "g");
    const headerMatch = roleHeaderRe.exec(text);
    if (!headerMatch) continue;
    const openIdx = text.indexOf("[", headerMatch.index);
    // walk to matching close — naive but OK for this file
    let depth = 1;
    let i = openIdx + 1;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (ch === "[") depth++;
      else if (ch === "]") depth--;
      i++;
    }
    if (depth !== 0) continue;
    const body = text.slice(openIdx + 1, i - 1);
    const rolePermRe = /"([a-z][a-z0-9_-]*(?::[a-z0-9_-]+)+)"/g;
    for (const m of body.matchAll(rolePermRe)) {
      roleMap[role].push(m[1]!);
    }
  }

  return { permissions, roleMap };
}

// ─── route-catalog.json loader ─────────────────────────────────────────────

export function loadCatalog(): RouteCatalog {
  const text = readFileSync(resolve(ROOT, CATALOG_PATH), "utf8");
  return JSON.parse(text) as RouteCatalog;
}

// ─── Code scanner ──────────────────────────────────────────────────────────

export interface CallSite {
  permission: string;
  kind: "sessionHasPermission" | "requirePermission" | "withApiRoutePermission" | "optionalTokenPermission" | "verifyBearerToken";
  file: string;
  line: number;
  /** For `sessionHasPermission` only: the variable name assigned (e.g. `canDelete`) */
  variable?: string;
  /** For `requirePermission` only: the API route file this came from */
  apiFile?: string;
}

export function scanCallSites(files: string[]): CallSite[] {
  const sites: CallSite[] = [];
  // sessionHasPermission(<expr>, "perm:key")  — `<expr>` may be `session`, `session!`, `input.session`, etc.
  // The perm literal allows hyphens in the namespace and underscores in the action,
  // and supports multi-segment perms like "ai:action:approve".
  // Allows args to span multiple lines (files/list/route.ts wraps
  // `sessionHasPermission(session,\n  "storage:manage-node")` across 3 lines).
  const sessionRe =
    /sessionHasPermission\(\s*[^,]+,\s*"([a-z][a-z0-9_-]*(?::[a-z0-9_-]+)+)"\s*\)/g;
  // Multi-line variant — fallback that scans full file text, not per-line.
  // Cap the arg gap at 80 chars so we don't accidentally skip past a
  // sibling call into an unrelated permission literal further down.
  const sessionReMultiline =
    /sessionHasPermission\(\s*[^,)]{0,80},\s*"([a-z][a-z0-9_-]*(?::[a-z0-9_-]+)+)"\s*\)/g;
  // requirePermission("perm:key") — multi-segment supported.
  const requireRe = /requirePermission\(\s*"([a-z][a-z0-9_-]*(?::[a-z0-9_-]+)+)"\s*\)/g;
  // verifyBearerToken(request, "perm:key")  — API tokens are a real
  // enforcement path, equivalent to requirePermission for non-cookie callers.
  const bearerRe =
    /verifyBearerToken\(\s*[^,]+,\s*"([a-z][a-z0-9_-]*(?::[a-z0-9_-]+)+)"\s*\)/g;
  // withApiRoute(  — match the wrapper opener; the `permission: "X"` arg
  // may be on the same line or 1-5 lines below, so we do a window scan.
  const withApiRouteRe = /\bwithApiRoute\s*\(/g;
  // `permission: "perm:key"` (no leading word boundary — `:` and `"` are
  // both non-word, so `\b` would never match between them).
  const permArgRe = /permission:\s*"([a-z][a-z0-9_-]*(?::[a-z0-9_-]+)+)"/g;
  // Bearer authentication intersects optional scopes with the token before projecting its session.
  const permissionsArgRe = /\b(?:permissions|optionalTokenPermissions):\s*\[([\s\S]*?)\]/g;
  const permissionLiteralRe = /"([a-z][a-z0-9_-]*(?::[a-z0-9_-]+)+)"/g;

  for (const file of files) {
    const text = readFileSync(resolve(ROOT, file), "utf8");
    const lines = text.split("\n");
    // multi-line `sessionHasPermission(\n  session,\n  "perm")` —
    // we'll do a fallback whole-file pass AFTER the per-line scan. Track
    // (file, line, permission) tuples already emitted by the line scan
    // so the multiline pass only adds genuinely-missed call sites.
    const perFileSeen = new Set<string>();
    const recordLineKey = (perm: string, lineNum: number) =>
      perFileSeen.add(`${perm}@${lineNum}`);
		// Collect literals for vocabulary checks. The method analyzer decides which guards run.
		if (/[\\/]route\.ts$/.test(file) && (text.includes("withApiRoute(") || text.includes("enforceApiGuard("))) {
			for (const match of text.matchAll(permArgRe)) {
				const lineNum = text.slice(0, match.index ?? 0).split("\n").length;
				sites.push({ permission: match[1]!, kind: "withApiRoutePermission", file, line: lineNum });
			}
			for (const arrayMatch of text.matchAll(permissionsArgRe)) {
				const kind = arrayMatch[0].startsWith("optionalTokenPermissions") ? "optionalTokenPermission" : "withApiRoutePermission";
				const valueOffset = (arrayMatch.index ?? 0) + arrayMatch[0].indexOf(arrayMatch[1]!);
				for (const match of arrayMatch[1]!.matchAll(permissionLiteralRe)) {
					const offset = valueOffset + (match.index ?? 0);
					const lineNum = text.slice(0, offset).split("\n").length;
					sites.push({ permission: match[1]!, kind, file, line: lineNum });
				}
			}
		}
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      // variable assignment: `const canX = sessionHasPermission(...)`
      const assignMatch = line.match(
        /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*sessionHasPermission\(/,
      );
      for (const m of line.matchAll(sessionRe)) {
        sites.push({
          permission: m[1]!,
          kind: "sessionHasPermission",
          file,
          line: i + 1,
          variable: assignMatch?.[1],
        });
        recordLineKey(m[1]!, i + 1);
      }
      for (const m of line.matchAll(requireRe)) {
        // Try to detect a nearby file:path comment for the route
        const fileMatch = line.match(/src\/app\/api\/[^"'\s)]+/);
        sites.push({
          permission: m[1]!,
          kind: "requirePermission",
          file,
          line: i + 1,
          apiFile: fileMatch?.[0],
        });
      }
      // verifyBearerToken(request, "perm:key") — API token enforcement.
      for (const m of line.matchAll(bearerRe)) {
        sites.push({
          permission: m[1]!,
          kind: "verifyBearerToken",
          file,
          line: i + 1,
        });
      }
      // withApiRoute wrapper — collect a window of up to 5 lines forward,
      // extract every `permission: "X"` arg, and record each as enforcement.
      // Skip if this same line already matched `requirePermission` / `sessionHasPermission`
      // to avoid double-counting in the (rare) case of a one-liner that mixes both.
      if (withApiRouteRe.test(line)) {
        withApiRouteRe.lastIndex = 0;
        const windowEnd = Math.min(lines.length, i + 6);
        for (let j = i; j < windowEnd; j++) {
          for (const m of lines[j]!.matchAll(permArgRe)) {
            sites.push({
              permission: m[1]!,
              kind: "withApiRoutePermission",
              file,
              line: j + 1,
            });
          }
        }
      }
    }
    // multi-line `sessionHasPermission(\n  session,\n  "perm")` —
    // whole-file fallback that adds only call sites the per-line scan
    // missed (deduplicated by `${perm}@${line}`).
    for (const m of text.matchAll(sessionReMultiline)) {
      const perm = m[1]!;
      const lineNum = text.slice(0, m.index ?? 0).split("\n").length;
      const key = `${perm}@${lineNum}`;
      if (perFileSeen.has(key)) continue;
      perFileSeen.add(key);
      sites.push({
        permission: perm,
        kind: "sessionHasPermission",
        file,
        line: lineNum,
      });
    }
  }
  return sites;
}

// ─── Cross-reference aggregator ────────────────────────────────────────────

type ApiRoute = RouteCatalog["apiRoutes"][number];
/** Resolves the permissions each exported method of a route enforces. */
export type MethodPermissionResolver = (route: ApiRoute) => Partial<Record<string, string[]>>;

/** The catalog's per-method permissions; older catalogs apply the file-level declaration to every method. */
export const catalogMethodPermissions: MethodPermissionResolver = route =>
  route.methodPermissions ?? Object.fromEntries(route.methods.map(method => [method, route.declaredPermissions]));

/** Analyze the route source; fall back to the catalog when the file is absent. */
export function sourceMethodPermissions(permissions: readonly string[]): MethodPermissionResolver {
  const analyzer = new RouteMethodAnalyzer(ROOT, new Set(permissions));
  return route => analyzer.methodPermissions(route.file) ?? catalogMethodPermissions(route);
}

// Explicitly reviewed public, self-scoped and independently authenticated methods.
export const INTENTIONALLY_PUBLIC: Readonly<Record<string, readonly string[]>> = {
  "/api/account/password": ["POST"],
  "/api/account/sessions/signout-others": ["POST"],
  "/api/account/sessions/signout": ["POST"],
  "/api/account/sessions": ["GET"],
  "/api/agent/v1/bootstrap": ["GET"],
  "/api/agent/v1/files": ["POST"],
  "/api/agent/v1/poll": ["POST"],
  "/api/auth/2fa/disable": ["POST"],
  "/api/auth/2fa/enable": ["POST"],
  "/api/auth/2fa/recovery-codes": ["POST"],
  "/api/auth/2fa/setup": ["POST"],
  "/api/auth/2fa/verify-login": ["POST"],
  "/api/auth/signout-all": ["POST"],
  "/api/auth/signout": ["POST"],
  "/api/docs/openapi.json": ["GET"],
  "/api/docs/openapi": ["GET"],
  "/api/itsm/inbound/[connectionId]": ["POST"],
  "/api/login": ["POST"],
  // Authenticates its own API token and holds each tool to its REST route's permissions (src/lib/mcp/DOMAIN.md).
  "/api/mcp": ["DELETE", "GET", "POST"],
  "/api/monitoring/web-vitals": ["POST"],
  "/api/notifications": ["DELETE", "GET", "PATCH"],
  "/api/preferences": ["GET", "PUT"],
  "/api/share/[token]/files": ["GET", "HEAD"],
  "/api/share/[token]": ["GET", "HEAD", "POST"],
  "/api/status/board": ["GET"],
  "/api/status/nodes/[publicId]/history": ["GET"],
  "/api/status/nodes/[publicId]": ["GET"],
  "/api/status": ["GET"],
  "/api/webdav/[storageNodeId]/[[...path]]": ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"],
};

function exemptionDrifts(routes: RouteCatalog["apiRoutes"], methodPermissions: MethodPermissionResolver): Drift[] {
  const drifts: Drift[] = [];
  const byPath = new Map(routes.map(route => [route.path, route]));
  for (const [path, methods] of Object.entries(INTENTIONALLY_PUBLIC)) {
    const route = byPath.get(path);
    const missing = methods.filter(method => !route?.methods.includes(method));
    if (missing.length) drifts.push({
      code: "exempt-route-missing",
      severity: "high",
      message: `Remove missing exemption for ${missing.join(", ")} ${path}`,
      context: { path, methods: missing },
    });
    const guarded = route ? methods.filter(method => methodPermissions(route)[method]?.length) : [];
    if (route?.declaredPermissions.length || guarded.length) drifts.push({
      code: "exempt-route-has-perm",
      severity: "high",
      message: `Remove exemption for ${guarded.length ? guarded.join(", ") + " " : ""}${path} because it declares permissions`,
      context: { path, methods: guarded.length ? guarded : methods, declaredPermissions: route?.declaredPermissions },
    });
  }
  return drifts;
}

export function buildUsage(
  callSites: CallSite[],
  catalog: RouteCatalog,
  permissions: string[],
  roleMap: Record<RoleKey, string[]>,
  methodPermissions: MethodPermissionResolver = catalogMethodPermissions,
): { usage: PermissionUsage[]; drifts: Drift[] } {
  const usageMap = new Map<string, PermissionUsage>();
  const drifts = exemptionDrifts(catalog.apiRoutes, methodPermissions);

  const usageFor = (permission: string): PermissionUsage => {
    let u = usageMap.get(permission);
    if (!u) usageMap.set(permission, (u = { permission, files: [], pages: [], apiRoutes: [], grantedToRoles: [] }));
    return u;
  };
  for (const p of permissions) usageFor(p);
  for (const [role, perms] of Object.entries(roleMap) as [RoleKey, string[]][]) {
    for (const p of perms) usageFor(p).grantedToRoles.push(role);
  }

  // Code call sites
  for (const cs of callSites) {
    const u = usageFor(cs.permission);
    u.files.push({ path: cs.file, line: cs.line });
    if (cs.kind === "sessionHasPermission") {
      // Only count page.tsx files as "page" usage; anything under
      // src/app/api/ is API-route logic and belongs in apiRoutes.
      if (cs.file.endsWith("/page.tsx") || cs.file.endsWith("page.tsx")) {
        const page = cs.file
          .replace(/^src\/app\//, "")
          .replace(/\/page\.tsx$/, "");
        if (!u.pages.includes(page)) u.pages.push(page);
      } else if (cs.file.includes("/api/")) {
        const apiRoute = cs.file
          .replace(/^src\/app\//, "/")
          .replace(/\/route\.ts$/, "");
        if (!u.apiRoutes.includes(apiRoute)) u.apiRoutes.push(apiRoute);
      }
    } else if (cs.kind === "requirePermission") {
      const apiRoute = (cs.apiFile ?? cs.file)
        .replace(/^src\/app\/api\//, "/api/")
        .replace(/\/route\.ts$/, "");
      if (!u.apiRoutes.includes(apiRoute)) u.apiRoutes.push(apiRoute);
    }
  }

  // Drift: perm-not-in-list
  for (const cs of callSites) {
    if (!permissions.includes(cs.permission)) {
      drifts.push({
        code: "perm-not-in-list",
        severity: "high",
        message: `Permission "${cs.permission}" is used in code but not in the PERMISSIONS tuple`,
        context: { file: cs.file, line: cs.line, kind: cs.kind },
      });
    }
  }
  // Drift: role grants unknown perm
  for (const [role, perms] of Object.entries(roleMap) as [RoleKey, string[]][]) {
    for (const p of perms) {
      if (!permissions.includes(p)) {
        drifts.push({
          code: "role-grants-unknown",
          severity: "high",
          message: `Role "${role}" grants unknown permission "${p}" (not in PERMISSIONS)`,
          context: { role, permission: p },
        });
      }
    }
  }
  // Drift: perm-without-role (admin excluded)
  for (const p of permissions) {
    const u = usageMap.get(p);
    if (!u) continue;
    if (u.grantedToRoles.length === 0) {
      drifts.push({
        code: "perm-without-role",
        severity: "medium",
        message: `Permission "${p}" is declared in PERMISSIONS but no non-admin role grants it`,
        context: { permission: p, roles: u.grantedToRoles },
      });
    }
  }
  // These routes enforce permissions selected at runtime.
  const dynamicPermRoutes = new Set<string>([
    "/api/storage/sftp-ops",
    "/api/files/list",
  ]);
  const routePath = (file: string) => file.replace(/^src\/app\//, "").replace(/\/route\.ts$/, "");
  for (const r of catalog.apiRoutes) {
    // Check newly exported handlers even before the catalog is regenerated.
    const perMethod = methodPermissions(r);
    const methods = new Set([...r.methods, ...Object.keys(perMethod)]);
    const missing = [...methods].filter(method => !perMethod[method]?.length && !INTENTIONALLY_PUBLIC[r.path]?.includes(method));
    if (missing.length || r.methods.length === 0) {
      drifts.push({
        code: "api-no-declared-perm",
        severity: "low",
        message: `API route ${missing.join(", ")} ${r.path} has no declared permissions or reviewed exemption`,
        context: { path: r.path, file: r.file, methods: missing },
      });
    }
    if (r.declaredPermissions.length > 0) {
      if (dynamicPermRoutes.has(r.path)) continue;
      // Only older catalogs without method information need the textual call-site fallback.
      const hasMethodInfo = r.methodPermissions !== undefined || methodPermissions !== catalogMethodPermissions;
      const checked = hasMethodInfo ? new Set(Object.values(perMethod).flat()) : undefined;
      const targetPath = routePath(r.file);
      for (const declared of r.declaredPermissions) {
        if (checked?.has(declared)) continue;
        const used = callSites.some((cs) => {
          if (cs.permission !== declared) return false;
          if (checked) return cs.kind === "optionalTokenPermission" && cs.file === r.file;
          if (cs.kind !== "requirePermission") return cs.file === r.file;
          const csPath = routePath(cs.file);
          return targetPath.startsWith(csPath) || csPath.startsWith(targetPath);
        });
        if (!used) {
          drifts.push({
            code: "api-decl-perm-unused",
            severity: "medium",
            message: `API route ${r.path} declares "${declared}" but the route handler doesn't enforce it via requirePermission("${declared}") or withApiRoute(..., { permission: "${declared}" }, ...)`,
            context: { path: r.path, declaredPermission: declared, file: r.file },
          });
        }
      }
    }
  }
  // Drift: page-button-perm-unused — variable assigned but never referenced
  // in the same file. We do a cheap textual check: collect the variable name
  // and confirm the same name appears elsewhere in the file (besides the
  // declaration line).
  const byFile = new Map<string, CallSite[]>();
  for (const cs of callSites) {
    if (cs.kind !== "sessionHasPermission" || !cs.variable) continue;
    const arr = byFile.get(cs.file) ?? [];
    arr.push(cs);
    byFile.set(cs.file, arr);
  }
  for (const [file, sites] of byFile) {
    const text = readFileSync(resolve(ROOT, file), "utf8");
    const lines = text.split("\n");
    for (const cs of sites) {
      if (!cs.variable) continue;
      // Count occurrences of the variable in lines OTHER than the
      // declaration line. If zero references, the variable is dead.
      const varName = cs.variable;
      let refs = 0;
      for (let i = 0; i < lines.length; i++) {
        if (i + 1 === cs.line) continue;
        if (lines[i]!.includes(varName)) refs++;
      }
      if (refs === 0) {
        drifts.push({
          code: "page-button-perm-unused",
          severity: "low",
          message: `In ${relative(ROOT, resolve(ROOT, file))}: variable "${varName}" is set from sessionHasPermission("${cs.permission}") but never referenced elsewhere in the file`,
          context: {
            file,
            line: cs.line,
            permission: cs.permission,
            variable: varName,
          },
        });
      }
    }
  }

  // Deterministic output: file-scan order differs between platforms
  // (Linux readdir is hash-ordered, Windows is alphabetical), so sort the
  // per-permission lists to keep generated docs identical everywhere.
  for (const u of usageMap.values()) {
    u.files.sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1));
    u.pages.sort();
    u.apiRoutes.sort();
  }

  return { usage: Array.from(usageMap.values()).sort((a, b) => a.permission.localeCompare(b.permission)), drifts };
}

// ─── Report writers ────────────────────────────────────────────────────────

export function buildMarkdown(report: AuditReport): string {
  const lines: string[] = [];
  const { summary, drifts, permissions } = report;

  lines.push("# VControlHub RBAC Audit Report");
  lines.push("");
  lines.push(
    `> Generated: ${report.generatedAt} | Permissions: ${summary.permissionsInList} | Roles: ${summary.rolesDefined} | API routes: ${summary.apiRoutesAudited} | Pages: ${summary.pagesAudited} | Drift: ${summary.driftCount}`,
  );
  lines.push("");
  lines.push(
    "This report cross-references four RBAC sources of truth:",
  );
  lines.push(
    "1. `src/lib/auth/rbac.ts` — `PERMISSIONS` tuple + `DEFAULT_ROLE_PERMISSIONS` map",
  );
  lines.push(`2. \`${CATALOG_PATH}\` — per-API-route and per-page \`declaredPermissions\``);
  lines.push(
    "3. `src/app/**/*.{ts,tsx}` — actual `sessionHasPermission(...)` and `requirePermission(...)` call sites",
  );
  lines.push(
    "4. Page-level permission gating (variable assignment + downstream usage)",
  );
  lines.push("");
  lines.push("## Drift by category");
  lines.push("");
  lines.push("| Code | Severity | Count |");
  lines.push("|---|---|---|");
  for (const [code, count] of Object.entries(summary.driftByCode)) {
    const sample = drifts.find((d) => d.code === code);
    const sev = sample?.severity ?? "low";
    lines.push(`| \`${code}\` | ${sev} | ${count} |`);
  }
  lines.push("");
  lines.push("## Permissions");
  lines.push("");
  lines.push(
    "| Permission | Granted to roles | Pages using | API routes using | Files |",
  );
  lines.push("|---|---|---|---|---|");
  for (const u of permissions) {
    const roles = u.grantedToRoles.length === 0 ? "_(none, admin implicit)_" : u.grantedToRoles.join(", ");
    lines.push(
      `| \`${u.permission}\` | ${roles} | ${u.pages.length} | ${u.apiRoutes.length} | ${u.files.length} |`,
    );
  }
  lines.push("");
  if (drifts.length > 0) {
    lines.push("## Drift details");
    lines.push("");
    for (const d of drifts) {
      lines.push(`### \`${d.code}\` (${d.severity})`);
      lines.push(d.message);
      if (d.context) {
        lines.push("");
        lines.push("```json");
        lines.push(JSON.stringify(d.context, null, 2));
        lines.push("```");
      }
      lines.push("");
    }
  } else {
    lines.push("## ✅ No drift detected");
  }
  return lines.join("\n") + "\n";
}

// ─── Main ──────────────────────────────────────────────────────────────────

/** Drift codes that fail the gate. page-button-perm-unused is a soft signal. */
export const BLOCKING_DRIFT_CODES: ReadonlySet<Drift["code"]> = new Set<Drift["code"]>([
  "perm-not-in-list",
  "perm-without-role",
  "role-grants-unknown",
  "api-no-declared-perm",
  "exempt-route-missing",
  "exempt-route-has-perm",
  "api-decl-perm-unused",
  "api-route-missing",
]);

export function blockingDrifts(report: Pick<AuditReport, "drifts">): Drift[] {
  return report.drifts.filter((drift) => BLOCKING_DRIFT_CODES.has(drift.code));
}

export function runAudit(options: { write?: boolean } = {}): AuditReport {
  if (!existsSync(resolve(ROOT, CATALOG_PATH))) {
    console.error(`Missing ${CATALOG_PATH} — run \`npm run route:catalog\` first`);
    process.exit(2);
  }
  if (!existsSync(resolve(ROOT, RBAC_PATH))) {
    console.error(`Missing ${RBAC_PATH}`);
    process.exit(2);
  }

  const { permissions, roleMap } = loadRbac();
  const catalog = loadCatalog();
  const files = collectSourceFiles();
  const callSites = scanCallSites(files);
  const { usage, drifts } = buildUsage(callSites, catalog, permissions, roleMap, sourceMethodPermissions(permissions));

  const driftByCode = Object.fromEntries([...BLOCKING_DRIFT_CODES, "page-button-perm-unused"].map(code => [code, 0])) as Record<Drift["code"], number>;
  for (const d of drifts) driftByCode[d.code]++;

  const report: AuditReport = {
    generatedAt: new Date().toISOString(),
    summary: {
      permissionsInList: permissions.length,
      rolesDefined: Object.keys(roleMap).length,
      apiRoutesAudited: catalog.apiRoutes.length,
      pagesAudited: catalog.pages.length,
      callSitesAudited: callSites.length,
      driftCount: drifts.length,
      driftByCode,
    },
    permissions: usage,
    drifts,
  };

  if (options.write !== false) {
    writeFileSync(
      resolve(ROOT, REPORT_JSON_PATH),
      JSON.stringify(report, null, 2) + "\n",
    );
    writeFileSync(resolve(ROOT, REPORT_MD_PATH), buildMarkdown(report));
  }

  return report;
}

function main() {
  const args = new Set(process.argv.slice(2));
  const write = !args.has("--no-write");
  const report = runAudit({ write });
  const { summary } = report;
  console.log(
    `loaded ${summary.permissionsInList} permissions, ${summary.rolesDefined} roles, ${summary.apiRoutesAudited} API routes, ${summary.pagesAudited} pages`,
  );
  console.log(
    `scanned ${summary.callSitesAudited} call sites, found ${summary.driftCount} drift(s)`,
  );
  if (write) {
    console.log(
      `wrote ${REPORT_JSON_PATH} (${statSync(resolve(ROOT, REPORT_JSON_PATH)).size} bytes)`,
    );
    console.log(
      `wrote ${REPORT_MD_PATH} (${statSync(resolve(ROOT, REPORT_MD_PATH)).size} bytes)`,
    );
  }
  for (const [code, count] of Object.entries(summary.driftByCode)) {
    if (count > 0) console.log(`  ${count}x  ${code}`);
  }
  const blocking = blockingDrifts(report);
  if (blocking.length === 0) {
    process.exit(0);
  }
  for (const drift of blocking) console.error(`RBAC drift [${drift.code}] ${drift.message}`);
  if (args.has("--report-only")) {
    console.warn(`${blocking.length} blocking RBAC drift(s) reported; --report-only keeps exit 0`);
    process.exit(0);
  }
  console.error(`${blocking.length} blocking RBAC drift(s): fix them, or review and add an explicit exception`);
  process.exit(1);
}

if (resolve(process.argv[1] || "") === resolve(__filename)) {
  main();
}
