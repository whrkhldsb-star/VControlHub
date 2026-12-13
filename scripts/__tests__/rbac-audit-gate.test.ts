// @vitest-environment node
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { INTENTIONALLY_PUBLIC, loadCatalog, type RouteCatalog } from "../rbac-audit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = path.resolve(".");
// tsx through node itself: the node_modules/.bin shim is a .cmd on Windows, which
// spawnSync cannot run without a shell.
const tsxCli = path.join(repo, "node_modules", "tsx", "dist", "cli.mjs");

function writeFixtureRoute(root: string, body: string) {
  const dir = path.join(root, "src", "app", "api", "fixture");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "route.ts"), body);
}

describe.skipIf(!existsSync(tsxCli))("rbac:audit gate", () => {
  let root: string;
  let routes: RouteCatalog["apiRoutes"];
  const save = () => writeFileSync(path.join(root, "src", "generated", "route-catalog.json"), JSON.stringify({ pages: [], apiRoutes: routes }));
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "vch-rbac-gate-"));
    mkdirSync(path.join(root, "src", "lib", "auth"), { recursive: true });
    mkdirSync(path.join(root, "src", "components"), { recursive: true });
    mkdirSync(path.join(root, "src", "generated"));
    mkdirSync(path.join(root, "docs"));
    copyFileSync(path.join(repo, "src", "lib", "auth", "rbac.ts"), path.join(root, "src", "lib", "auth", "rbac.ts"));
    // Only the reviewed exemptions: their sources are absent here, so nothing else could pass.
    routes = loadCatalog().apiRoutes.filter(route => Object.hasOwn(INTENTIONALLY_PUBLIC, route.path));
    routes.push({ path: "/api/fixture", file: "src/app/api/fixture/route.ts", methods: ["GET"], declaredPermissions: ["server:read"] });
    save();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [tsxCli, path.join(repo, "scripts", "rbac-audit.ts"), "--no-write", ...args], { cwd: root, encoding: "utf8" });

  it("fails on a route that declares a permission it does not enforce", () => {
    writeFixtureRoute(root, "export async function GET() { return new Response('open to everyone'); }\n");
    const result = run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toMatch(/api-decl-perm-unused/);
    expect(existsSync(path.join(root, "docs", "rbac-audit.json"))).toBe(false);
  });

  it("fails a route whose GET is guarded while DELETE is open", () => {
    writeFixtureRoute(root, [
      'export async function GET(request: Request) { return withApiRoute(request, { permission: "server:read" }, async () => new Response("ok")); }',
      "export async function DELETE() { return new Response('deleted for everyone'); }",
    ].join("\n"));
    routes.find(route => route.path === "/api/fixture")!.methods = ["DELETE", "GET"];
    save();
    const result = run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("[api-no-declared-perm] API route DELETE /api/fixture has no declared permissions");
    expect(result.stderr).not.toContain("GET /api/fixture");
  });

  it("rejects cleared options and a local guard even when their permission literals appear in the file", () => {
    writeFixtureRoute(root, [
      'import { withApiRoute } from "@/lib/auth/api-guard";',
      'import { requirePermission } from "@/lib/auth/session";',
      'const secureOptions = { permission: "server:read" };',
      'export const GET = req => withApiRoute(req, { ...secureOptions, permission: undefined }, () => null);',
      'export function DELETE() { { function requirePermission() {} return requirePermission("server:read"); } }',
      'export const POST = req => withApiRoute(req, { ...secureOptions, permission: "server:write" }, () => null);',
    ].join("\n"));
    const result = run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("[api-no-declared-perm] API route GET, DELETE /api/fixture");
    expect(result.stderr).toContain('[api-decl-perm-unused] API route /api/fixture declares "server:read"');
  });

  it("checks new source methods before the catalog has been regenerated", () => {
    writeFixtureRoute(root, [
      'export function GET() { return requirePermission("server:read"); }',
      'export function DELETE() { return logPermission("server:read"); }',
    ].join("\n"));
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("[api-no-declared-perm] API route DELETE /api/fixture");
  });

  it("fails when a re-export cannot be analyzed", () => {
    writeFixtureRoute(root, 'export { handle as GET } from "./missing";');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('cannot resolve exported HTTP method GET from "./missing"');
  });

  it("passes when the route enforces its declared permission", () => {
    writeFixtureRoute(root, 'export async function GET(request: Request) { return withApiRoute(request, { permission: "server:read" }, async () => new Response("ok")); }\n');
    const result = run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it.each([
    ["missing path", "exempt-route-missing"],
    ["removed method", "exempt-route-missing"],
    ["new permission", "exempt-route-has-perm"],
    ["new method", "api-no-declared-perm"],
  ])("blocks a %s on an exempt route", (change, code) => {
    writeFixtureRoute(root, 'export function GET() { return requirePermission("server:read"); }');
    const route = routes.find(r => r.path === "/api/preferences")!;
    if (change === "missing path") routes = routes.filter(r => r !== route);
    if (change === "removed method") route.methods = ["GET"];
    if (change === "new permission") route.declaredPermissions = ["server:read"];
    if (change === "new method") route.methods.push("DELETE");
    save();
    const result = run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain(`[${code}]`);
    expect(result.stderr).toContain(change === "new method" ? "DELETE /api/preferences" : "/api/preferences");
  });

  it("keeps the informational mode available behind --report-only", () => {
    writeFixtureRoute(root, "export async function GET() { return new Response('open'); }\n");
    expect(run("--report-only").status).toBe(0);
  });
});
