// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildDomainGraph, layerBackEdges, libDomainOf, mutualPairs, resolveImport, stronglyConnectedComponents } from "../arch/graph";
import { AUDIT_TEST_NAME, isProductionSource, isTestFile, measure, type ScannedFile } from "../arch/measure";
import { compareToBaseline, toBaseline, type Metric } from "../arch/ratchet";
import { auditCommentLines, countLines, extractComments, scanSourceFile } from "../arch/scan";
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
    imports: [],
    auditCommentLines: [],
    helperDefinitions: [],
    driverBranches: 0,
    csrfFetchUses: 0,
    errorMessageMatches: 0,
    usesServerDirective: false,
    ...overrides,
  });

  it("classifies test and production files", () => {
    expect(["src/lib/__tests__/a.ts", "src/app/b.test.tsx", "e2e/c.spec.ts"].every(isTestFile)).toBe(true);
    expect(isProductionSource("src/lib/a.ts")).toBe(true);
    expect(["src/lib/a.test.ts", "src/test/setup.ts", "src/types/x.d.ts", "scripts/a.ts", "src/app/globals.css"].some(isProductionSource)).toBe(false);
  });

  it("names audit-round tests, not behaviour tests that mention a provider or feature", () => {
    const rounds = ["src/lib/__tests__/xhigh-w4-shard2-fixes.test.ts", "src/lib/ai/__tests__/r19-phase4-hardening.test.ts", "src/lib/__tests__/tr-037-schemas.test.ts", "src/lib/__tests__/whole-project-audit-fixes.test.ts", "e2e/audit-remediation-isolated.spec.ts", "src/lib/__tests__/deep-4shard-audit-fixes.test.ts"];
    const behaviours = ["src/app/ai/__tests__/detect-capabilities-claude.test.ts", "src/lib/alert/__tests__/remediation.test.ts", "src/components/__tests__/audit-chain-drawer.test.tsx", "src/lib/audit/__tests__/retention.test.ts"];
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

  it("reports unrecorded improvements and lets 'total' items move between files", () => {
    const result = compareToBaseline([metric("set", "set", { "a.ts": 1 }), metric("capped", "capped", { "big.ts": 899 }), metric("total", "total", { "moved.ts": 3 }, 3), metric("fresh", "total", {}, 0)], baseline);
    expect(result.regressions).toEqual([]);
    expect(result.improvements.map((delta) => delta.message)).toEqual(["set: 2 -> 1", "gone: b.ts", "big.ts: 900 -> 899"]);
    expect(result.unbaselined).toEqual(["fresh"]);
  });
});
