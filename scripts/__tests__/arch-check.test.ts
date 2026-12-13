// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildDomainGraph, layerBackEdges, libDomainOf, mutualPairs, resolveImport, stronglyConnectedComponents } from "../arch/graph";
import { AUDIT_TEST_NAME, TOOL_COMMENT_PATHS, isProductionSource, isTestFile, measure, type ScannedFile } from "../arch/measure";
import { compareToBaseline, toBaseline, type Metric } from "../arch/ratchet";
import { auditCommentLines, countLines, extractComments, scanSourceFile, toolAuditComments } from "../arch/scan";
import ts from "typescript";

const scan = (source: string, path = "src/lib/example.ts") => scanSourceFile(path, source);
const comments = (source: string, path = "src/app/example.tsx") =>
  extractComments(source, ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));

describe("arch scan: imports and comments", () => {
  it("collects static, dynamic, re-exported, required and type-level imports", () => {
    const facts = scan([
      'import { a } from "@/lib/a";',
      'import type { B } from "./b";',
      'export * from "../c";',
      'const d = await import("@/lib/d");',
      'const e = require("node:fs");',
      'type F = typeof import("@/lib/f");',
    ].join("\n"));
    expect(facts.imports).toEqual(["@/lib/a", "./b", "../c", "@/lib/d", "node:fs", "@/lib/f"]);
    expect(facts.importsByKind).toEqual({
      static: ["@/lib/a", "../c", "node:fs"], dynamic: ["@/lib/d"], typeOnly: ["./b", "@/lib/f"],
    });
  });

  it("distinguishes erased specifiers from side effects, mixed bindings and runtime re-exports", () => {
    const facts = scan(`
      import "./init"; import { type A, type B as C } from "./types";
      import d, { type D } from "./default"; import { type T, foo } from "./mixed";
      export type * from "./dto"; export { type T } from "./type";
      export { type A, b } from "./values"; export * as ns from "./namespace";
      import fn = require("./fn"); import type Shape = require("./shape");
    `);
    expect(facts.importsByKind.static).toEqual(["./init", "./default", "./mixed", "./values", "./namespace", "./fn"]);
    expect(facts.importsByKind.typeOnly).toEqual(["./types", "./dto", "./type", "./shape"]);
  });

  it("finds real comments and skips look-alikes inside strings, templates, regexes and JSX text", () => {
    const source = [
      'const url = "http://example.test/TR-012";',
      "const tpl = `see //${url} /* not a comment */`;",
      "const re = /\\/\\/ TR-013/;",
      "export const View = () => <p>a // TR-014 b {/* jsx comment */}</p>;",
      "try { run(); } catch { /* swallowed */ }",
      "// trailing",
    ].join("\n");
    expect(comments(source)).toEqual(["/* jsx comment */", "/* swallowed */", "// trailing"]);
  });

  it("flags audit IDs, rounds and model-named audits but not provider or standard names", () => {
    const flagged = [
      "// TR-052: redirect after the password change",
      "/** Only a wrong guess is charged (S3-P2-6). */",
      "// Same rule as storage/streaming.ts (A4-24)",
      "// PATCH: change an active link (S3-5).",
      "// Extracted from ai-client.tsx in R31.",
      "// Security invariants enforced (INV-A1..A6)",
      "// regression from the Fable 5.2 audit round",
    ];
    const clean = [
      "// Gemini sends no index, some providers repeat the id",
      "// the o-series and GPT-5 refuse max_tokens",
      "// SHA-256 of the UTF-8 body, ISO-8601 timestamps, TEST-NET-1",
      "// S3-compatible endpoints such as R2/MinIO or R2 / Backblaze B2",
      "// ECDSA P-256 keys are accepted",
    ];
    expect(auditCommentLines(flagged)).toHaveLength(flagged.length);
    expect(auditCommentLines(clean)).toEqual([]);
    expect(auditCommentLines(["/**\n * fine\n * R19: approval cards\n */"])).toEqual(["R19: approval cards"]);
  });

  it("reads Prisma schema and root shell script comments, not strings that contain comment markers", () => {
    const schema = [
      "model Job {",
      '  url String @default("https://example.test//TR-013") // TR-012: keep the legacy column',
      "  /// R19: approval cards",
      "  id String @id // plain note",
      "}",
    ].join("\n");
    expect(toolAuditComments("prisma/schema.prisma", schema)).toEqual(["TR-012: keep the legacy column", "R19: approval cards"]);
    expect(toolAuditComments("deploy.sh", 'echo "# TR-014" # A4-24: rotate\n')).toEqual(["A4-24: rotate"]);
    expect(["prisma/schema.prisma", "deploy.sh", "docker-entrypoint.sh", "scripts/a.ts", "deploy/lib/b.sh"].every((path) => TOOL_COMMENT_PATHS.test(path))).toBe(true);
    expect(["prisma/seed.ts", "prisma/migrations/1/migration.sql", "docs/x.sh", "README.md"].some((path) => TOOL_COMMENT_PATHS.test(path))).toBe(false);
  });

  it("counts lines like wc -l, with or without a trailing newline", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\nb")).toBe(2);
  });
});

describe("arch scan: code patterns", () => {
  it("counts local definitions of tracked helpers, not aliases or imports", () => {
    const facts = scan([
      'import { formatBytes } from "@/lib/format/bytes";',
      "function isRecord(value: unknown) { return typeof value === 'object'; }",
      "const formatTime = (iso: string) => iso;",
      "const formatSize = formatImageSize;",
      "const readCookie = useCallback((name: string) => name, []);",
      "class Worker { private getWorkerState() { return {}; } }",
      "export { formatBytes };",
    ].join("\n"));
    expect(facts.helperDefinitions.sort()).toEqual(["formatTime", "getWorkerState", "isRecord", "readCookie"]);
  });

  it("counts storage driver branches in comparisons, switches and literal lists", () => {
    const facts = scan([
      'if (node.driver === "SFTP") a();',
      'if ("LOCAL" !== storageNode?.driver) b();',
      "if (nextDriver === StorageDriver.AGENT) c();",
      'switch (input.driver) { case "WEBDAV": case "AGENT": break; default: break; }',
      'const known = ["LOCAL", "SFTP"].includes(driver);',
      'const docker = container.logDriver === "json-file";',
      "const same = node.driver === other.driver;",
    ].join("\n"));
    expect(facts.driverBranches).toBe(6);
  });

  it("counts csrfFetch calls and value references but not imports, exports or declarations", () => {
    const facts = scan([
      'import { csrfFetch } from "@/lib/auth/csrf-client";',
      'export { csrfFetch } from "@/lib/auth/csrf-client";',
      'await csrfFetch("/api/a");',
      'await csrfFetch<{ ok: boolean }>("/api/b", { method: "POST" });',
      "useResource(key, csrfFetch);",
      "const client = { csrfFetch: other };",
    ].join("\n"));
    expect(facts.csrfFetchUses).toBe(3);
    expect(scan("export async function csrfFetch() { return csrfFetch(); }").csrfFetchUses).toBe(1);
  });

  it("counts string matching on error.message only", () => {
    const facts = scan([
      'if (error.message.includes("ENOENT")) a();',
      'if ((err as Error).message?.startsWith("x")) b();',
      "if (/timeout/i.test(error.message)) c();",
      'if (String(e.message).includes("y")) d();',
      'if (message.includes("port")) e();',
      'if (text.includes("message")) f();',
    ].join("\n"));
    expect(facts.errorMessageMatches).toBe(4);
  });

  it("detects module- and function-level 'use server' directives only in directive position", () => {
    expect(scan('"use server";\nexport async function a() {}').usesServerDirective).toBe(true);
    expect(scan('export async function a() { "use server"; return 1; }').usesServerDirective).toBe(true);
    expect(scan('const x = 1;\n"use server";').usesServerDirective).toBe(false);
    expect(scan('"use client";\nexport const label = "use server";').usesServerDirective).toBe(false);
  });
});

describe("arch graph", () => {
  const known = new Set(["src/lib/db.ts", "src/lib/db/json.ts", "src/lib/http/api.ts", "src/lib/auth/session.ts", "src/lib/auth/index.ts"]);
  const exists = (path: string) => known.has(path);

  it("resolves alias, relative and .js specifiers and maps them to domains", () => {
    expect(resolveImport("src/app/page.tsx", "@/lib/db", exists)).toBe("src/lib/db.ts");
    expect(resolveImport("src/lib/http/api.ts", "../auth", exists)).toBe("src/lib/auth/index.ts");
    expect(resolveImport("src/lib/http/x.ts", "./api.js", exists)).toBe("src/lib/http/api.ts");
    expect(resolveImport("src/lib/http/x.ts", "zod", exists)).toBeNull();
    expect(resolveImport("src/lib/http/x.ts", "@/lib/missing/thing", exists)).toBe("src/lib/missing/thing");
    expect(["src/lib/db.ts", "src/lib/db/json.ts", "src/lib/db"].map(libDomainOf)).toEqual(["db", "db", "db"]);
    expect(["src/lib/rate-limit-store.ts", "src/lib/storage/a/b.ts", "src/app/page.tsx"].map(libDomainOf)).toEqual(["rate-limit", "storage", null]);
  });

  it("finds cycles, mutual pairs and foundation back-edges", () => {
    const graph = buildDomainGraph(
      [
        { path: "src/lib/http/api.ts", imports: ["@/lib/auth/session", "@/lib/db"] },
        { path: "src/lib/auth/session.ts", imports: ["@/lib/http/api", "@/lib/storage/x"] },
        { path: "src/lib/storage/x.ts", imports: ["@/lib/auth/session"] },
        { path: "src/lib/db.ts", imports: [] },
      ],
      (path) => known.has(path) || path === "src/lib/storage/x.ts",
    );
    expect(stronglyConnectedComponents(graph)).toEqual([["auth", "http", "storage"]]);
    expect(mutualPairs(graph)).toEqual(["auth <-> http", "auth <-> storage"]);
    expect(layerBackEdges(graph, ["http", "db"], ["db", "http"])).toEqual({ "http -> auth": 1 });
  });
});

describe("arch measure", () => {
  const file = (path: string, overrides: Partial<ScannedFile> = {}): ScannedFile => ({
    path,
    loc: 10,
    ...scanSourceFile(path, ""),
    ...overrides,
  });

  const measured = (sources: Record<string, string>) => {
    const files = Object.entries(sources).map(([path, text]) => ({ path, loc: countLines(text), ...scanSourceFile(path, text) }));
    return toBaseline(measure(files, Object.keys(sources))).metrics;
  };

  it("classifies test and production files", () => {
    expect(["src/lib/__tests__/a.ts", "src/app/b.test.tsx", "e2e/c.spec.ts"].every(isTestFile)).toBe(true);
    expect(isProductionSource("src/lib/a.ts")).toBe(true);
    expect(["src/lib/a.test.ts", "src/test/setup.ts", "src/types/x.d.ts", "src/lib/y.d.mts", "scripts/a.ts", "src/app/globals.css"].some(isProductionSource)).toBe(false);
  });

  it("counts files in each sorted static SCC, including intra-domain cycles and direct self-imports", () => {
    const metrics = measured({
      "src/lib/jobs.ts": "",
      "src/lib/jobs/worker.ts": 'import { type Job, run } from "@/lib/jobs/"; import type { Meta } from "./index";',
      "src/lib/jobs/index.ts": 'export { run } from "./queue.js";',
      "src/lib/jobs/queue.ts": 'import "./worker"; import "../self";',
      "src/lib/self.ts": 'import "./self";',
      "src/lib/other.ts": 'import "@/components/other"; import "./missing";',
      "src/components/other.tsx": 'import "@/lib/other";',
    });
    const cycles = metrics["cycles.staticRuntimeFileCycles"];
    expect(cycles).toMatchObject({ gate: "set", value: 4 });
    expect(cycles?.items).toEqual({
      "src/lib/jobs/index.ts | src/lib/jobs/queue.ts | src/lib/jobs/worker.ts": 3, "src/lib/self.ts": 1,
    });
  });

  it("keeps dynamic and type-only edges in the domain graph and out of the static file gate", () => {
    const metrics = measured({
      "src/lib/a.ts": 'import "./b"; import "./c";',
      "src/lib/b.ts": 'export { type A } from "./a"; type T = import("./a").A;',
      "src/lib/c.ts": 'void import("./a");',
    });
    expect(metrics["cycles.cyclicDomains"]?.value).toBe(3);
    expect(metrics["cycles.staticRuntimeFileCycles"]).toMatchObject({ value: 0, items: {} });
    expect(metrics["cycles.dynamicRuntimeFileCycles"]).toMatchObject({
      gate: "set", value: 1, items: { "src/lib/a.ts | src/lib/c.ts": 2 },
    });
  });

  it("flags undated forwarding modules and recognises dated shims and public entry points", () => {
    const alias = 'export type { T } from "./new";';
    const metrics = measured({
      "src/lib/old.ts": alias,
      "src/components/old.tsx": `${alias}\nexport { View } from "./new";`,
      "src/lib/dated.ts": `// compat(remove by 2027-03-31): callers still use the old path\n${alias}`,
      "src/lib/mixed.ts": `${alias} export const x = 1;`,
      "src/lib/user/index.ts": alias,
      "src/lib/user/service.ts": alias,
      "src/app/account/loading.tsx": 'export { default } from "../spinner";',
      "src/lib/api.ts": `${alias} export { x } from "./other";`,
    });
    expect(metrics["hygiene.undatedReexportShims"]).toMatchObject({
      gate: "set", value: 2, items: { "src/lib/old.ts": 1, "src/components/old.tsx": 1 },
    });
  });

  it("counts each component importing app code once, including relative, lazy and type imports", () => {
    const metrics = measured({
      "src/components/bell.tsx": 'import "@/app/time"; export { now } from "@/app/time";',
      "src/components/forms/user.tsx": 'import type { User } from "../../app/account/types";',
      "src/components/lazy.ts": 'void import("../app/account/actions");',
      "src/components/ok.ts": 'import "@/application/time"; import "../lib/app"; import "./app/view";',
      "src/app/page.tsx": 'import "./time"; import "@/components/bell";',
    });
    expect(metrics["layers.componentsImportsApp"]).toMatchObject({ gate: "set", value: 3, items: {
      "src/components/bell.tsx": 1, "src/components/forms/user.tsx": 1, "src/components/lazy.ts": 1,
    } });
  });

  it("names audit-round tests, not behaviour tests that mention a provider or feature", () => {
    const rounds = [
      "src/lib/__tests__/xhigh-w4-shard2-fixes.test.ts", "src/lib/ai/__tests__/r19-phase4-hardening.test.ts", "src/lib/__tests__/tr-037-schemas.test.ts",
      "src/lib/__tests__/whole-project-audit-fixes.test.ts", "e2e/audit-remediation-isolated.spec.ts", "src/lib/__tests__/deep-4shard-audit-fixes.test.ts",
      "src/app/ai/__tests__/use-ai-chat-stream-r19.test.ts", "src/lib/ai/__tests__/execution-mode-r20.test.ts", "src/lib/ai/__tests__/r21.spec.tsx",
    ];
    const behaviours = [
      "src/app/ai/__tests__/detect-capabilities-claude.test.ts", "src/lib/alert/__tests__/remediation.test.ts", "src/components/__tests__/audit-chain-drawer.test.tsx",
      "src/lib/audit/__tests__/retention.test.ts", "src/lib/http/__tests__/error-retry.test.ts", "src/app/__tests__/router.test.tsx",
    ];
    expect(rounds.filter((path) => !AUDIT_TEST_NAME.test(path))).toEqual([]);
    expect(behaviours.filter((path) => AUDIT_TEST_NAME.test(path))).toEqual([]);
  });

  it("measures layering, size and legacy metrics from scanned files", () => {
    const files = [
      file("src/lib/db.ts"),
      file("src/lib/http/api.ts", { imports: ["@/lib/settings/service"] }),
      file("src/lib/settings/service.ts", { loc: 501 }),
      file("src/lib/i18n/dictionaries/ai.ts", { loc: 2000 }),
      file("src/app/page.tsx", { imports: ["@/lib/db"], csrfFetchUses: 2 }),
      file("src/lib/auth/csrf-client.ts", { csrfFetchUses: 5 }),
      file("src/lib/storage/drivers/sftp.ts", { driverBranches: 4 }),
      file("src/lib/files/copy.ts", { driverBranches: 1, helperDefinitions: ["isRecord", "isRecord"] }),
    ];
    const metrics = Object.fromEntries(measure(files, [...files.map((f) => f.path), "src/lib/__tests__/fable-closeout-1.test.ts"]).map((m) => [m.id, m]));
    expect(metrics["layers.foundationBackEdges"]?.items).toEqual({ "http -> settings": 1 });
    expect(metrics["layers.appImportsDb"]?.items).toEqual({ "src/app/page.tsx": 1 });
    expect(metrics["size.oversizedFiles"]?.items).toEqual({ "src/lib/settings/service.ts": 501 });
    expect(metrics["legacy.storageDriverBranches"]?.value).toBe(1);
    expect(metrics["legacy.csrfFetchUses"]?.value).toBe(2);
    expect(metrics["dup.helperDefinitions"]?.items.isRecord).toBe(2);
    expect(metrics["hygiene.auditNamedTests"]?.value).toBe(1);
  });

  it("counts names forwarded from another domain outside public index modules, unless a dated compat comment covers them", () => {
    const metrics = measured({
      "src/lib/settings/user-preferences.ts": "export const a = 1, b = 2; export type C = 1;",
      "src/lib/settings/app-identity.ts": "export const x = 1, y = 2;",
      "src/lib/preferences/user-preferences.ts": 'export { a, b, type C } from "@/lib/settings/user-preferences";',
      "src/lib/branding.ts": 'import { x, y } from "./settings/app-identity";\nexport { x, y };',
      "src/lib/jobs/queue.ts": 'export { run } from "./service"; export { parse } from "zod";',
      "src/lib/jobs/service.ts": "export const run = 1;",
      "src/lib/jobs/index.ts": 'export { a } from "@/lib/settings/user-preferences";',
      "src/lib/jobs/legacy.ts": '// compat(remove by 2027-03-31): old callers import here\nexport { b } from "../settings/user-preferences";',
      "src/components/prefs.ts": 'export { a } from "@/lib/settings/user-preferences";',
    });
    expect(metrics["hygiene.crossDomainReexports"]).toMatchObject({
      gate: "capped", value: 5, items: { "src/lib/preferences/user-preferences.ts": 3, "src/lib/branding.ts": 2 },
    });
  });

  it("counts raw JSON responses in API handlers and effect-driven api.get loading in UI files", () => {
    const metrics = measured({
      "src/app/api/x/route.ts": 'export function GET() { return NextResponse.json({ ok: true }); } export const POST = () => Response.json({}, { status: 201 });',
      "src/app/api/x/route-get.ts": "export function list() { return Response.json([]); } export function wrapped() { return jsonResponse([]); }",
      "src/app/api/x/body.ts": "export async function read(res: Response) { return res.json(); }",
      "src/lib/http/json-response.ts": "export function jsonResponse(data: unknown) { return Response.json(data); }",
      "src/app/servers/page.tsx": 'useEffect(() => { void api.get("/api/servers").then(setRows); }, []);',
      "src/components/panel.tsx": 'React.useEffect(() => { api.get<{ ok: boolean }>("/api/a"); });',
      "src/lib/hooks/use-thing.ts": 'useEffect(() => { void api.get("/api/thing"); }, []);',
      "src/app/settings/page.tsx": 'useEffect(() => setReady(true), []); const save = () => api.post("/api/s", {});',
      "src/app/files/page.tsx": 'const refresh = () => api.get("/api/files");',
      "src/lib/server/poll.ts": 'useEffect(() => { void api.get("/api/x"); });',
    });
    expect(metrics["legacy.rawNextResponseJsonInRoutes"]).toMatchObject({
      gate: "total", value: 3, items: { "src/app/api/x/route.ts": 2, "src/app/api/x/route-get.ts": 1 },
    });
    expect(metrics["legacy.useEffectApiGetFiles"]).toMatchObject({
      gate: "set", value: 3, items: { "src/app/servers/page.tsx": 1, "src/components/panel.tsx": 1, "src/lib/hooks/use-thing.ts": 1 },
    });
  });

  it("exempts exactly the four canonical helpers, not other names in their files", () => {
    const canonical = {
      "src/lib/type-guards.ts": "export function isRecord() {}",
      "src/lib/format/bytes.ts": "export function formatBytes() {}",
      "src/lib/datetime/format.ts": "export const formatTime = () => '';",
      "src/lib/http/request-cookie.ts": "export function readCookie() {}",
    };
    expect(measured(canonical)["dup.helperDefinitions"]?.value).toBe(0);
    const metrics = measured({
      ...canonical,
      "src/lib/type-guards.ts": "export function isRecord() {} function formatTime() {}",
      "src/lib/http/request-cookie.ts": "export function readCookie() {} function extractCookie() {}",
      "src/app/page.tsx": "function isRecord() {} const formatBytes = () => '';",
    });
    expect(metrics["dup.helperDefinitions"]).toMatchObject({ value: 4, items: { isRecord: 1, formatBytes: 1, formatTime: 1, readCookie: 1 } });
  });

  it("counts importing files per platform back-edge and keeps composition above both lower layers", () => {
    const metrics = measured({
      "src/lib/composition/worker-registry.ts": 'import "../storage/worker"; import "../workers/base";',
      "src/lib/composition/maintenance-worker.ts": 'import "../backup/service";',
      "src/lib/workers/start.ts": 'import "../composition/worker-registry"; import "../job/queue";',
      "src/lib/job/queue.ts": 'import "../db"; import "../storage/service"; import type { T } from "../storage/types";',
      "src/lib/job/other.ts": 'void import("@/lib/storage/service");',
      "src/lib/http/util.ts": 'import "@/lib/composition/maintenance-worker";',
      "src/lib/settings/policy.ts": 'import "../type-guards"; import "../auth/session"; import "../settings/values";',
      "src/lib/auth/session.ts": 'import "../settings/runtime";',
      "src/lib/backup/worker.ts": 'import "../job/queue";',
    });
    expect(metrics["layers.foundationBackEdges"]?.items).toEqual({ "http -> composition": 1 });
    expect(metrics["layers.platformBackEdges"]).toMatchObject({ gate: "capped", value: 2 });
    expect(metrics["layers.platformBackEdges"]?.items).toEqual({ "job -> storage": 2, "workers -> composition": 1 });
  });

  it("counts wildcard barrels and active-job helper definitions only in src/lib", () => {
    const metrics = measured({
      "src/lib/jobs/index.ts": 'export * from "./queues"; export type * from "./types"; export { run } from "./service";',
      "src/lib/jobs/queues.ts": `
        async function hasActiveJob() {}
        const hasActiveCopyJob = async () => true;
        class Queue { hasActiveScanJob() {} }
        const hasActiveSyncJob = hasActiveCopyJob;
        hasActiveJob(); function hasActiveJobs() {}
      `,
      "src/components/view.tsx": 'export * from "./views"; function hasActiveJob() {}',
    });
    expect(metrics["hygiene.exportStarBarrels"]).toMatchObject({ value: 2, items: { "src/lib/jobs/index.ts": 2 } });
    expect(metrics["dup.hasActiveJobHelpers"]).toMatchObject({ value: 3, items: { "src/lib/jobs/queues.ts": 3 } });
  });

  it("distinguishes real error construction and literal comparisons from type guards and other fields", () => {
    const metrics = measured({
      "src/app/page.tsx": `
        throw Object.assign(new Error("boom"), { code: "STOP" });
        Object.assign(new Error(), details);
        Object.assign(new TypeError(), details); Object.assign({}, new Error()); other.assign(new Error(), {});
        if (err?.name === "AbortError" || "LeaseLostError" !== (err as Error).name) stop();
        if (err.message === "retry" || "stop" === String(err.message)) stop();
        if (typeof err.message === "string" && err.name === "Alice" && err.message === other.message) more();
        if (message === "retry" || name === "AbortError" || err.message.includes("err")) more();
        // err.name === "FakeError"; err.message === "comment";
      `,
      "src/lib/service.ts": 'if (err.message === "bad") fail();',
    });
    expect(metrics["errors.objectAssignCode"]?.value).toBe(2);
    expect(metrics["errors.errorNameChecks"]?.value).toBe(2);
    expect(metrics["errors.errorMessageExact"]?.value).toBe(3);
    expect(metrics["legacy.errorMessageMatching"]?.value).toBe(1);
  });

  it("counts Prisma client imports and re-exports per file, including aliases, but permits db's own exports", () => {
    const metrics = measured({
      "src/app/page.tsx": 'import type { Prisma } from "@prisma/client"; void import("@prisma/client");',
      "src/components/card.tsx": 'const client = require("@prisma/client/runtime");',
      "src/components/list.tsx": 'import "@prisma/client-extra";',
      "src/lib/db.ts": 'export { prisma } from "./db/client";',
      "src/lib/db/client.ts": 'import { PrismaClient } from "@prisma/client"; export const prisma = new PrismaClient();',
      "src/lib/db/index.ts": 'export { prisma } from "./client";',
      "src/lib/jobs/public.ts": 'export { prisma as client } from "../db"; export { prisma } from "../db";',
      "src/lib/jobs/index.ts": 'export * from "@/lib/db";',
      "src/lib/jobs/alias.ts": 'import { prisma as db } from "../db"; export { db };',
      "src/lib/jobs/client.ts": 'import { prisma } from "../db"; export default prisma;',
      "src/lib/jobs/dto.ts": 'export type * from "../db"; export { isUniqueViolation } from "../db";',
      "src/lib/jobs/service.ts": 'import { prisma } from "../db"; export const list = () => prisma.job.findMany();',
    });
    expect(metrics["layers.appImportsPrismaClient"]?.items).toEqual({ "src/app/page.tsx": 1, "src/components/card.tsx": 1 });
    expect(metrics["layers.libReexportsPrisma"]?.items).toEqual({
      "src/lib/jobs/public.ts": 1, "src/lib/jobs/index.ts": 1, "src/lib/jobs/alias.ts": 1, "src/lib/jobs/client.ts": 1,
    });
  });
});

describe("arch ratchet", () => {
  const metric = (id: string, gate: Metric["gate"], items: Record<string, number>, value = Object.keys(items).length): Metric => ({ id, title: id, gate, value, items });
  const baseline = toBaseline([
    metric("set", "set", { "a.ts": 1, "b.ts": 1 }),
    metric("capped", "capped", { "big.ts": 900 }),
    metric("total", "total", { "x.ts": 3 }, 3),
  ]);

  it("passes when nothing changed", () => {
    expect(compareToBaseline([metric("set", "set", { "a.ts": 1, "b.ts": 1 }), metric("capped", "capped", { "big.ts": 900 }), metric("total", "total", { "x.ts": 3 }, 3)], baseline)).toEqual({ regressions: [], improvements: [], unbaselined: [] });
  });

  it("fails on growth, on a new item even when the count is unchanged, and on a grown capped item", () => {
    const result = compareToBaseline([metric("set", "set", { "a.ts": 1, "c.ts": 1 }), metric("capped", "capped", { "big.ts": 901 }), metric("total", "total", { "y.ts": 4 }, 4)], baseline);
    expect(result.regressions.map((delta) => delta.message)).toEqual(["new: c.ts", "big.ts: 900 -> 901", "total: 3 -> 4 (grew: y.ts (+4))"]);
  });

  const oversized = (items: Record<string, number>) => metric("size.oversizedFiles", "capped", items);
  const beforeSplit = toBaseline([oversized({ "service.ts": 1500, "other.ts": 650 })]);

  it("accepts renamed or retained split sources even when the number of oversized files increases", () => {
    const splits: Record<string, number>[] = [
      { "queries.ts": 600 },
      { "queries.ts": 600, "commands.ts": 550 },
      { "service.ts": 800, "queries.ts": 600 },
    ];
    for (const items of splits) {
      const current = [oversized({ ...items, "other.ts": 650 })];
      const result = compareToBaseline(current, beforeSplit);
      expect(result.regressions).toEqual([]);
      expect(result.improvements).toContainEqual(expect.objectContaining({ message: expect.stringContaining("total oversized LOC") }));
      expect(compareToBaseline(current, toBaseline(current)).improvements).toEqual([]);
    }
  });

  it("requires a strict decrease across the whole split and keeps individual caps on surviving files", () => {
    const check = (items: Record<string, number>) => compareToBaseline([oversized({ "other.ts": 650, ...items })], beforeSplit);
    expect(check({ "service.ts": 1500, "new.ts": 501 }).regressions).toContainEqual(expect.objectContaining({ message: "new: new.ts (501)" }));
    expect(check({ "queries.ts": 900, "commands.ts": 600 }).regressions).not.toHaveLength(0);
    expect(check({ "queries.ts": 901, "commands.ts": 600 }).regressions).not.toHaveLength(0);
    expect(check({ "queries.ts": 600, "other.ts": 651 }).regressions).toEqual([{ metric: "size.oversizedFiles", message: "other.ts: 650 -> 651" }]);
  });

  it("reports unrecorded improvements and lets 'total' items move between files", () => {
    const result = compareToBaseline([metric("set", "set", { "a.ts": 1 }), metric("capped", "capped", { "big.ts": 899 }), metric("total", "total", { "moved.ts": 3 }, 3), metric("fresh", "total", {}, 0)], baseline);
    expect(result.regressions).toEqual([]);
    expect(result.improvements.map((delta) => delta.message)).toEqual(["set: 2 -> 1", "gone: b.ts", "big.ts: 900 -> 899"]);
    expect(result.unbaselined).toEqual(["fresh"]);
  });
});
