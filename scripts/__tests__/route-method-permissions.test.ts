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

  it("survives re-export cycles and reports unreadable routes as unknown", () => {
    const analyzer = new RouteMethodAnalyzer(root, vocabulary);
    expect(analyzer.methodPermissions("src/app/api/e/route.ts")).toEqual({ POST: [] });
    expect(analyzer.methodPermissions("src/app/api/missing/route.ts")).toBeUndefined();
  });
});
