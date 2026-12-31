// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RouteMethodAnalyzer } from "../lib/route-method-permissions";

const vocabulary = new Set(["server:read", "server:write", "server:delete", "storage:write", "storage:delete"]);
let root: string;

function source(file: string, lines: string[]) {
  const target = join(root, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, lines.join("\n") + "\n");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vch-route-methods-"));
  source("src/app/api/a/route.ts", [
    'import { withApiRoute } from "@/lib/auth/api-guard";',
    'import { requirePermission } from "@/lib/auth/session";',
    'import { removeAll } from "./delete";',
    'const READ = { permission: "server:read" } as const;',
    "export async function GET(request: Request) { return withApiRoute(request, READ, async () => new Response('ok')); }",
    "export const HEAD = GET;",
    "export async function DELETE(request: Request) { return removeAll(request); }",
    'export async function PATCH(request: Request) { const write = request.headers.has("x"); await requirePermission(write ? "server:write" : "server:read"); return new Response(); }',
    "export async function PUT() { return new Response('open to everyone'); }",
  ]);
  source("src/app/api/a/delete.ts", [
    'import { withApiRoute } from "@/lib/auth/api-guard";',
    'export function removeAll(request: Request) { return guarded(request, { permission: "server:delete" }); }',
    "function guarded(request: Request, options: object) { return withApiRoute(request, options, async () => new Response()); }",
  ]);
  source("src/app/api/b/route.ts", ['export { GET, DELETE as POST } from "../a/route";']);
  source("src/app/api/c/route.ts", [
    'import { checkAccess } from "@/lib/servers/access";',
    "export async function GET(request: Request) { return checkAccess(request); }",
  ]);
  source("src/lib/servers/access.ts", ['export function checkAccess() { return requirePermission("server:read"); }']);
  source("src/app/api/d/route.ts", [
    'import { GET as shared } from "@/app/api/a/route";',
    "export function GET(request: Request) { return shared(request); }",
  ]);
  source("src/app/api/e/route.ts", ['export { GET } from "./other";', "export function POST() { return new Response(); }"]);
  source("src/app/api/e/other.ts", ['export { GET } from "./route";']);
  source("src/app/api/f/route.ts", [
    'const OPERATIONS = { remove: "storage:delete", copy: "storage:write" } as const;',
    "export async function POST(request: Request) {",
    '  const op = new URL(request.url).searchParams.get("op") as keyof typeof OPERATIONS;',
    "  if (!sessionHasPermission(session, OPERATIONS[op])) return new Response(null, { status: 403 });",
    "  return new Response();",
    "}",
  ]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("per-method route permissions", () => {
  it("reads the shared operation guards without treating optional token grants as required", () => {
    source("src/lib/operations/access.ts", [
      'export const list = { permission: "server:read", optionalTokenPermissions: ["storage:write"] } satisfies Guard;',
      'export const remove = { permissions: ["server:write", "server:delete"] } satisfies Guard;',
    ]);
    source("src/app/api/shared/route.ts", [
      'import { withApiRoute } from "@/lib/auth/api-guard";',
      'import { list, remove } from "@/lib/operations/access";',
      "export function GET(request) { return withApiRoute(request, { ...list, rateLimit }, handler); }",
      "export function DELETE(request) { return withApiRoute(request, { ...remove, bodySchema }, handler); }",
    ]);
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.analyze("src/app/api/shared/route.ts")?.methodPermissionGroups)
      .toEqual({ GET: [["server:read"]], DELETE: [["server:write", "server:delete"]] });
  });

  it("attributes each guard to the method that enforces it", () => {
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.methodPermissions("src/app/api/a/route.ts")).toEqual({
      GET: ["server:read"],
      HEAD: ["server:read"],
      DELETE: ["server:delete"],
      PATCH: ["server:read", "server:write"],
      PUT: [],
    });
  });

  it("follows re-exported and aliased methods to their sibling modules", () => {
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.methodPermissions("src/app/api/b/route.ts")).toEqual({ GET: ["server:read"], POST: ["server:delete"] });
    expect(analyzer.methodPermissions("src/app/api/d/route.ts")).toEqual({ GET: ["server:read"] });
  });

  it("collects every permission a runtime-selected check can require", () => {
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.methodPermissions("src/app/api/f/route.ts")).toEqual({ POST: ["storage:delete", "storage:write"] });
  });

  it("does not credit a check hidden in domain code to the route", () => {
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.methodPermissions("src/app/api/c/route.ts")).toEqual({ GET: [] });
  });

  it("rejects unresolved method exports even alongside a readable method", () => {
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(() => analyzer.methodPermissions("src/app/api/e/route.ts")).toThrow(/cannot resolve exported HTTP method GET/);
    expect(analyzer.methodPermissions("src/app/api/missing/route.ts")).toBeUndefined();
  });

  it.each([
    ['export { handle as DELETE } from "./missing";', /DELETE.*missing/],
    ['export { PATCH } from "@/lib/handlers";', /PATCH.*handlers/],
    ['export { missing as PUT };', /PUT/],
    ['export * from "./unknown";', /cannot resolve export \*.*unknown/],
  ])("fails explicitly on %s", (declaration, diagnostic) => {
    source("src/app/api/export/route.ts", ["export const GET = () => null;", declaration]);
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(() => analyzer.methodPermissions("src/app/api/export/route.ts")).toThrow(diagnostic);
  });

  it("uses syntax for method names and ignores type-only exports, comments and strings", () => {
    source("src/app/api/export/route.ts", [
      'export * from "../b/route";',
      'export type { PATCH } from "./types";',
      '// export function DELETE() {}',
      'const text = "export const HEAD = get";',
      'const options = () => text;',
      'export { options as OPTIONS };',
    ]);
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.methodPermissions("src/app/api/export/route.ts")).toEqual({
      GET: ["server:read"], POST: ["server:delete"], OPTIONS: [],
    });
  });

  it("only credits the permission argument of an explicit guard", () => {
    source("src/app/api/check/route.ts", [
      'import { withApiRoute as guarded } from "@/lib/auth/api-guard";',
      'export const GET = req => guarded(req, { errorMessage: "server:read", optionalTokenPermissions: ["server:write"] }, () => null);',
      'export const POST = () => logPermission("server:write");',
      'export const DELETE = () => audit({ permission: "server:delete" });',
      'export const PATCH = req => verifyBearerToken(req, "server:write");',
      'export const PUT = req => enforceApiGuard({ request: req, permission: "storage:write" });',
      'export const HEAD = () => requireApiPermission("server:read");',
      'export const OPTIONS = () => guarded(req, { permission: "storage:delete" }, () => null);',
    ]);
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.methodPermissions("src/app/api/check/route.ts")).toEqual({
      GET: [], POST: [], DELETE: [], PATCH: ["server:write"], PUT: ["storage:write"],
      HEAD: ["server:read"], OPTIONS: ["storage:delete"],
    });
  });

  it.each([
    ["...secureOptions, permission: undefined", []],
    ["...secureOptions, permission: getPermission()", []],
    ["...secureOptions, ...unknownOptions", []],
    ["...secureOptions, ...{ permission: undefined }", []],
    ["...secureOptions, ...{ errorMessage: 'failed' }", ["server:read"]],
    ["...secureOptions, ...(flag ? {} : { requireAuth: true })", ["server:read"]],
    ["...secureOptions, ...(flag ? {} : { permission: 'server:write' })", ["server:read", "server:write"]],
    ["...secureOptions, ...{ permission: 'server:write' }", ["server:write"]],
    ["permission: 'server:read', permission: 'server:write'", ["server:write"]],
    ["...unknownOptions, permission: 'server:write'", ["server:write"]],
    ["...secureOptions, ['permission']: undefined", []],
    ["...secureOptions, permission: cleared.permission", []],
    ["...secureOptions, permission", ["server:write"]],
    ["permissions: ['server:write'], ...secureOptions, permission: undefined", ["server:write"]],
    ["...secureOptions, permissions: ['server:write']", ["server:read"]],
  ])("uses the effective permission in { %s }", (options, expected) => {
    source("src/app/api/options/route.ts", [
      'import { withApiRoute } from "@/lib/auth/api-guard";',
      'const secureOptions = { permission: "server:read" };',
      'const cleared = { permission: "server:read", ...{ permission: undefined } };',
      'const permission = "server:write";',
      `export const GET = req => withApiRoute(req, { ${options} }, () => null);`,
    ]);
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.analyze("src/app/api/options/route.ts")).toEqual({
      methodPermissions: { GET: expected },
      methodPermissionGroups: { GET: expected.length ? [expected] : [] },
    });
  });

  it("applies spread overrides to dot, literal and constant permission lookups", () => {
    source("src/app/api/indexed/route.ts", [
      'const key = "permission";',
      'const opts = { permission: "server:read", ...(flag ? { permission: undefined } : {}) };',
      'export const GET = () => requirePermission(opts[key]);',
      'export const POST = () => requirePermission(opts["permission"]);',
      'export const HEAD = () => requirePermission(opts.permission);',
      'export const PUT = () => requirePermission(({ ...opts, [key]: "server:write" })[key]);',
    ]);
    expect(new RouteMethodAnalyzer(root, vocabulary).analyze("src/app/api/indexed/route.ts")).toEqual({
      methodPermissions: { GET: [], POST: [], HEAD: [], PUT: ["server:write"] },
      methodPermissionGroups: { GET: [], POST: [], HEAD: [], PUT: [["server:write"]] },
    });
  });

  it("does not credit overwritten permissions through indirect constant keys or spread-bearing dynamic lookups", () => {
    source("src/app/api/indirect-indexed/route.ts", [
      'const KEYS = { auth: "permission" } as const;',
      'const key = KEYS.auth;',
      'const opts = { permission: "server:read", ...(flag ? { permission: undefined } : {}) } as const;',
      'export const GET = () => requirePermission(opts[key]);',
      'export const POST = (dynamicKey: keyof typeof opts) => requirePermission(opts[dynamicKey]);',
      'export const PUT = () => requirePermission(({ ...opts, [key]: "server:write" })[key]);',
    ]);
    expect(new RouteMethodAnalyzer(root, vocabulary).analyze("src/app/api/indirect-indexed/route.ts")).toEqual({
      methodPermissions: { GET: [], POST: [], PUT: ["server:write"] },
      methodPermissionGroups: { GET: [], POST: [], PUT: [["server:write"]] },
    });
  });

  it("preserves alternatives when the guard options use different permission slots", () => {
    source("src/app/api/conditional/route.ts", [
      'const options = flag ? { permission: "server:read" } : { permissions: ["server:write"] };',
      'export const GET = req => withApiRoute(req, options, () => null);',
    ]);
    expect(new RouteMethodAnalyzer(root, vocabulary).analyze("src/app/api/conditional/route.ts")).toEqual({
      methodPermissions: { GET: ["server:read", "server:write"] },
      methodPermissionGroups: { GET: [["server:read", "server:write"]] },
    });
  });

  it("resolves shadowed guard names in their lexical scope, including hoisted bindings", () => {
    source("src/app/api/shadow/route.ts", [
      'import { requirePermission as guard } from "@/lib/auth/session";',
      'export function GET() { { guard("server:read"); function guard() {} } }',
      'export function POST() { { const guard = () => null; guard("server:read"); } return guard("server:write"); }',
      'export function PATCH() { { let guard; guard("server:read"); } }',
      'export function DELETE() { { var guard = () => null; } return guard("server:delete"); }',
      'export const HEAD = guard => guard("server:read");',
      'export const PUT = ({ guard }) => guard("server:write");',
      'export function OPTIONS() { { guard("server:read"); const guard = () => null; } }',
    ]);
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.methodPermissions("src/app/api/shadow/route.ts")).toEqual({
      GET: [], POST: ["server:write"], PATCH: [], DELETE: [], HEAD: [], PUT: [], OPTIONS: [],
    });
  });

  it("keeps conditional checks out of mandatory groups and preserves alternative permissions", () => {
    source("src/app/api/groups/route.ts", [
      'export function POST(req) {',
      '  const options = { permissions: ["server:write", "server:read"] };',
      '  return withApiRoute(req, options, ({ session }) => {',
      '    if (!sessionHasPermission(session, "storage:write")) throw new Error();',
      '    if (req.remove) return requirePermission("storage:delete");',
      '  });',
      '}',
    ]);
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.analyze("src/app/api/groups/route.ts")).toEqual({
      methodPermissions: { POST: ["server:read", "server:write", "storage:delete", "storage:write"] },
      methodPermissionGroups: { POST: [["server:write", "server:read"], ["storage:write"]] },
    });
  });
});
