/**
 * What the route catalog has to show: every entry of the navigation opens a page, and every exported method of every API
 * route asks for a permission or is listed here as reviewed.
 *
 * TypeScript refuses a permission that does not exist, and `npm run route:catalog` records which permissions each method
 * really asks for (`lib/route-method-permissions.ts`).
 *
 *   npm run route:verify
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { verifiedRouteCatalog } from "./build-route-catalog";

type Catalog = ReturnType<typeof verifiedRouteCatalog>;
export type ApiRoute = Pick<Catalog["apiRoutes"][number], "path" | "file" | "methods" | "guardMode" | "declaredPermissions" | "methodPermissions">;

/** Reviewed methods without a permission: public, about the caller's own account, or with an authentication of their own. */
export const OPEN_METHODS: Readonly<Record<string, readonly string[]>> = {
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

/** These choose the permission while they run. */
const CHOOSES_PERMISSION = new Set(["/api/storage/sftp-ops", "/api/files/list"]);

/** Open to a machine's Agent and to signed-in people, not to everybody. */
const GUARD_MODES: Readonly<Record<string, string>> = {
  "/api/agent/v1/bootstrap": "bearer",
  "/api/agent/v1/files": "bearer",
  "/api/agent/v1/poll": "bearer",
  "/api/docs/openapi": "withApiRoute",
};

/** A token may use these scopes inside the handler; they do not admit it. */
function optionalTokenPermissions(source: string): string {
  return [...source.matchAll(/\boptionalTokenPermissions:\s*\[([\s\S]*?)\]/g)].map((match) => match[1]).join();
}

export function routeProblems(routes: readonly ApiRoute[], read: (file: string) => string): string[] {
  const problems: string[] = [];
  for (const [path, methods] of Object.entries(OPEN_METHODS)) {
    const route = routes.find((one) => one.path === path);
    for (const method of methods) {
      if (!route?.methods.includes(method)) problems.push(`${method} ${path} is gone: take it off OPEN_METHODS`);
      else if (route.methodPermissions[method as keyof typeof route.methodPermissions]?.length) problems.push(`${method} ${path} asks for a permission: take it off OPEN_METHODS`);
    }
  }
  for (const { path, file, methods, guardMode, declaredPermissions, methodPermissions } of routes) {
    if (methods.length === 0) problems.push(`${path} exports no method`);
    if (guardMode === "unspecified" || (GUARD_MODES[path] ?? guardMode) !== guardMode) problems.push(`${path} has the guard "${guardMode}", expected ${GUARD_MODES[path] ?? "one, or a `// guardMode:` line"}`);
    for (const method of methods) {
      if (!methodPermissions[method as keyof typeof methodPermissions]?.length && !OPEN_METHODS[path]?.includes(method)) problems.push(`${method} ${path} asks for no permission: guard it, or review it and add it to OPEN_METHODS`);
    }
    const asked = new Set(Object.values(methodPermissions).flat());
    const unasked = CHOOSES_PERMISSION.has(path) ? [] : declaredPermissions.filter((permission) => !asked.has(permission));
    const optional = unasked.length ? optionalTokenPermissions(read(file)) : "";
    for (const permission of unasked) {
      if (!optional.includes(`"${permission}"`)) problems.push(`${path} names ${permission}, and none of its methods asks for it`);
    }
  }
  return problems;
}

function main() {
  const catalog = verifiedRouteCatalog();
  const pages = new Set(catalog.pages.map((page) => page.path));
  const { main, system, mobileHrefs } = catalog.sidebar;
  const problems = [
    ...[...main, ...system].map((item) => item.href).concat(mobileHrefs).filter((href) => !pages.has(href)).map((href) => `the navigation leads to ${href}, which has no page`),
    ...routeProblems(catalog.apiRoutes, (file) => readFileSync(file, "utf8")),
  ];
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log(`${catalog.pages.length} pages and ${catalog.apiRoutes.length} API routes are in order`);
}

if (resolve(process.argv[1] ?? "") === resolve(__filename)) main();
