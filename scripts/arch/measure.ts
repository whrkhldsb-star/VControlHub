/**
 * The metrics `npm run arch:check` ratchets, measured from the working tree.
 * AGENTS.md states the rule behind each one; scripts/arch-check-baseline.json
 * holds the numbers the code may not exceed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { buildDomainGraph, layerBackEdges, libDomainOf, mutualPairs, resolveImport, stronglyConnectedComponents } from "./graph";
import type { Metric } from "./ratchet";
import { countLines, scanSourceFile, TRACKED_HELPERS, type FileFacts } from "./scan";

/** Lowest layer: these domains may import only each other and the utilities below. */
export const FOUNDATION_DOMAINS = ["db", "errors", "http", "i18n", "crypto", "concurrency", "rate-limit", "security"];
/** Dependency-free utilities that sit in the foundation layer; they are held to the same rule. */
export const FOUNDATION_UTILITIES = ["config", "logging", "text", "format", "datetime", "shell-quote", "bigint-patch", "cache", "sanitize", "type-guards"];

export const OVERSIZED_LOC = 500;
/** Data files where length is not a design smell: translation dictionaries only grow with features. */
const OVERSIZED_EXEMPT = /^src\/lib\/i18n\/dictionaries\//;
/** The only place storage driver names may be compared once the StorageDriver interface lands. */
export const STORAGE_DRIVER_HOME = "src/lib/storage/drivers/";
/** `csrfFetch` is defined (and calls itself) here; every other reference is a call site to migrate. */
export const CSRF_FETCH_HOME = "src/lib/auth/csrf-client.ts";

/**
 * Test files named after an audit model, round, wave or shard instead of the behaviour they cover.
 * Superset of `/(astra|fable|opus|gemini|xhigh|-r\d+-|wave\d|shard\d|closeout)/i` that also catches
 * round prefixes (`r19-...`), audit-ID names (`tr-037-...`) and `*-audit-*-fixes` / `audit-remediation` batches.
 */
export const AUDIT_TEST_NAME =
  /(astra|fable|opus|gemini|sonnet|xhigh|closeout|(?:^|[-_/])r\d+[a-z]?-|wave[-_]?\d|shard[-_]?\d|\dshard|(?:^|[-_/])tr-\d{3}|audit-(?:[a-z0-9]+-)*(?:fixes|remediation))/i;

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const SKIP_DIRECTORIES = new Set([".git", "node_modules", ".next", "dist", "coverage", "tmp"]);

export type ScannedFile = FileFacts & { path: string; loc: number };

export function isTestFile(path: string): boolean {
  return SOURCE_FILE.test(path) && (/(?:^|\/)__tests__\//.test(path) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path));
}

export function isProductionSource(path: string): boolean {
  return path.startsWith("src/") && SOURCE_FILE.test(path) && !path.endsWith(".d.ts") && !path.startsWith("src/test/") && !isTestFile(path);
}

function walk(root: string, directory: string, out: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name) && !entry.name.startsWith("node_modules.")) walk(root, join(directory, entry.name), out);
    } else if (entry.isFile()) {
      out.push(relative(root, join(directory, entry.name)).split(sep).join("/"));
    }
  }
}

/** Tracked and untracked-but-not-ignored files (so new violations count before they are committed). */
export function listRepositoryFiles(root: string): string[] {
  try {
    const output = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return [...new Set(output.split("\0").filter(Boolean))].filter((path) => existsSync(join(root, path))).sort();
  } catch {
    const files: string[] = [];
    walk(root, root, files);
    return files.sort();
  }
}

export function scanRepository(root: string): { files: ScannedFile[]; allPaths: string[] } {
  const allPaths = listRepositoryFiles(root);
  const files = allPaths.filter(isProductionSource).map((path) => {
    const text = readFileSync(join(root, path), "utf8");
    return { path, loc: countLines(text), ...scanSourceFile(path, text) };
  });
  return { files, allPaths };
}

/** `file path -> n` for every file where `n > 0`. */
function perFile(files: readonly ScannedFile[], count: (file: ScannedFile) => number): Record<string, number> {
  const items: Record<string, number> = {};
  for (const file of files) {
    const value = count(file);
    if (value > 0) items[file.path] = value;
  }
  return items;
}

const asSet = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, 1]));
const size = (items: Record<string, number>) => Object.keys(items).length;
const sum = (items: Record<string, number>) => Object.values(items).reduce((total, value) => total + value, 0);

export function measure(files: readonly ScannedFile[], allPaths: readonly string[]): Metric[] {
  const known = new Set(allPaths);
  const exists = (path: string) => known.has(path);
  const importers = (scope: readonly ScannedFile[], matches: (target: string) => boolean) =>
    asSet(
      scope
        .filter((file) =>
          file.imports.some((specifier) => {
            const target = resolveImport(file.path, specifier, exists);
            return target !== null && matches(target);
          }),
        )
        .map((file) => file.path),
    );

  const graph = buildDomainGraph(files, exists);
  const cycles = stronglyConnectedComponents(graph);
  const layer = [...FOUNDATION_DOMAINS, ...FOUNDATION_UTILITIES];
  const helpers: Record<string, number> = Object.fromEntries(Object.keys(TRACKED_HELPERS).map((group) => [group, 0]));
  for (const file of files) for (const group of file.helperDefinitions) helpers[group] = (helpers[group] ?? 0) + 1;

  const largestCycle = asSet(cycles[0] ?? []);
  const cyclicDomains = asSet(cycles.flat());
  const pairs = asSet(mutualPairs(graph));
  const backEdges = layerBackEdges(graph, layer, layer);
  const uiImportsDb = importers(
    files.filter((file) => file.path.startsWith("src/app/") || file.path.startsWith("src/components/")),
    (target) => libDomainOf(target) === "db",
  );
  const libImportsUi = importers(
    files.filter((file) => file.path.startsWith("src/lib/")),
    (target) => /^src\/(?:app|components)\//.test(target),
  );
  const auditTests = asSet(allPaths.filter((path) => isTestFile(path) && AUDIT_TEST_NAME.test(path)));
  const auditComments = perFile(files, (file) => file.auditCommentLines.length);
  const oversized = perFile(files, (file) => (file.loc > OVERSIZED_LOC && !OVERSIZED_EXEMPT.test(file.path) ? file.loc : 0));
  const driverBranches = perFile(files, (file) => (file.path.startsWith(STORAGE_DRIVER_HOME) ? 0 : file.driverBranches));
  const csrfFetch = perFile(files, (file) => (file.path === CSRF_FETCH_HOME ? 0 : file.csrfFetchUses));
  const messageMatching = perFile(files, (file) => file.errorMessageMatches);
  const useServer = asSet(files.filter((file) => file.usesServerDirective).map((file) => file.path));

  return [
    { id: "cycles.largestScc", title: "domains in the largest src/lib import cycle", gate: "total", value: size(largestCycle), items: largestCycle },
    { id: "cycles.cyclicDomains", title: "src/lib domains inside any import cycle", gate: "total", value: size(cyclicDomains), items: cyclicDomains },
    { id: "cycles.mutualPairs", title: "src/lib domain pairs that import each other", gate: "set", value: size(pairs), items: pairs },
    { id: "layers.foundationBackEdges", title: "foundation -> higher-layer domain edges (files per edge)", gate: "capped", value: size(backEdges), items: backEdges },
    { id: "layers.appImportsDb", title: "src/app + src/components files importing @/lib/db or @/lib/db/*", gate: "set", value: size(uiImportsDb), items: uiImportsDb },
    { id: "layers.libImportsUi", title: "src/lib files importing src/app or src/components", gate: "set", value: size(libImportsUi), items: libImportsUi },
    { id: "hygiene.auditNamedTests", title: "test files named after an audit model/round/wave/shard", gate: "set", value: size(auditTests), items: auditTests },
    { id: "hygiene.auditComments", title: "comment lines citing audit IDs, rounds or models in production src/", gate: "capped", value: sum(auditComments), items: auditComments },
    { id: "size.oversizedFiles", title: `production src/ files over ${OVERSIZED_LOC} lines (each may only shrink)`, gate: "capped", value: size(oversized), items: oversized },
    { id: "dup.helperDefinitions", title: "definitions of copy-pasted helpers (target: 1 canonical each)", gate: "capped", value: sum(helpers), items: helpers },
    { id: "legacy.storageDriverBranches", title: `storage driver comparisons outside ${STORAGE_DRIVER_HOME}`, gate: "total", value: sum(driverBranches), items: driverBranches },
    { id: "legacy.csrfFetchUses", title: "csrfFetch references in production src/ (migrate to api.*)", gate: "total", value: sum(csrfFetch), items: csrfFetch },
    { id: "legacy.errorMessageMatching", title: "error.message string matching (use error classes/codes)", gate: "total", value: sum(messageMatching), items: messageMatching },
    { id: "legacy.useServerModules", title: "files with a 'use server' directive (migrate to route handlers)", gate: "set", value: size(useServer), items: useServer },
  ];
}
