/**
 * The metrics `npm run arch:check` ratchets, measured from the working tree.
 * AGENTS.md states the rule behind each one; scripts/arch-check-baseline.json
 * holds the numbers the code may not exceed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { buildDomainGraph, domainEntryUsage, fileCycles, layerBackEdges, libDomainOf, mutualPairs, resolveImport, stronglyConnectedComponents } from "./graph";
import type { Metric } from "./ratchet";
import { countLines, OVERSIZED_FUNCTION_LOC, scanSourceFile, scanToolComments, type CommentFacts, type FileFacts } from "./scan";

/** Lowest layer: these domains may import only each other and the utilities below. */
export const FOUNDATION_DOMAINS = ["db", "errors", "http", "i18n", "crypto", "concurrency", "rate-limit", "security"];
/** Dependency-free utilities that sit in the foundation layer; they are held to the same rule. */
export const FOUNDATION_UTILITIES = ["config", "logging", "text", "format", "datetime", "shell-quote", "cache", "sanitize", "type-guards"];
/** Process wiring (`composition`) sits above domains, never in the platform allowlist. */
export const PLATFORM_DOMAINS = ["auth", "audit", "job", "workers", "notification", "settings"];

export const OVERSIZED_LOC = 500;
/** Data files where length is not a design smell: translation dictionaries only grow with features. */
const OVERSIZED_EXEMPT = /^src\/lib\/i18n\/dictionaries\//;
/** Test names must describe the behaviour they cover; a round number may lead or end the name. */
export const AUDIT_TEST_NAME =
  /(astra|fable|opus|gemini|sonnet|xhigh|closeout|(?:^|[-_/])r\d+[a-z]?(?:-|\.(?:test|spec)\.)|wave[-_]?\d|shard[-_]?\d|\dshard|(?:^|[-_/])tr-\d{3}|audit-(?:[a-z0-9]+-)*(?:fixes|remediation))/i;

/** Domain public modules may forward their own and lower layers' symbols; other files may not forward another domain. */
const INDEX_MODULE = /\/index\.[cm]?[jt]sx?$/;
/** Shared UI and pages: data loading belongs in a resource hook, not in a hand-written effect. */
const UI_LAYER = /^src\/(?:app|components|lib\/hooks|lib\/ui)\//;
const RESOURCE_HOOK = /^src\/lib\/hooks\/use-(?:api-resource|team-directory|user-directory|resource-polling)\.ts$/;

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;
/** Tooling held to the comment rule besides production sources: scripts, deploy with its templates, root shell scripts, configuration, container and workflow files, and the schema. */
export const TOOL_COMMENT_PATHS = /^(?:(?:scripts|deploy)\/.*\.(?:[cm]?[jt]sx?|sh|example)|[^/]+\.(?:sh|ya?ml)|Dockerfile|\.env\.example|[^/]+\.config\.[cm]?[jt]s|\.github\/.*\.ya?ml|prisma\/schema\.prisma)$/;
const SKIP_DIRECTORIES = new Set([".git", "node_modules", ".next", "dist", "coverage", "tmp"]);

export type ScannedFile = FileFacts & { path: string; loc: number };
type CommentFile = CommentFacts & { path: string };

/** The page folder of a file under src/app: its first segment, or "(root)" for the files beside the root layout. */
export function pageFolderOf(path: string): string | null {
  const match = /^src\/app\/([^/]+)(\/.+)?$/.exec(path);
  if (!match) return null;
  return match[2] ? match[1]! : "(root)";
}

export function isTestFile(path: string): boolean {
  return SOURCE_FILE.test(path) && (path.startsWith("src/test/") || /(?:^|\/)__tests__\//.test(path) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path));
}

export function isProductionSource(path: string): boolean {
  return path.startsWith("src/") && SOURCE_FILE.test(path) && !/\.d\.[cm]?ts$/.test(path) && !isTestFile(path);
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

export function scanRepository(root: string) {
  return scanFiles(listRepositoryFiles(root), path => readFileSync(join(root, path), "utf8"));
}

export function scanFiles(allPaths: readonly string[], read: (path: string) => string) {
  const files: ScannedFile[] = [];
  const toolComments: CommentFile[] = [];
  for (const path of allPaths) {
    if (isProductionSource(path)) {
      const text = read(path);
      files.push({ path, loc: countLines(text), ...scanSourceFile(path, text) });
    } else if (TOOL_COMMENT_PATHS.test(path) || (path.startsWith("src/") && isTestFile(path)) || /^agent-files\/.*\.go$/.test(path)) {
      const comments = scanToolComments(path, read(path));
      if (comments.auditCommentLines.length || comments.compatDates.length) toolComments.push({ path, ...comments });
    }
  }
  return { files, allPaths, toolComments };
}

/** `file path -> n` for every file where `n > 0`. */
function perFile<T extends { path: string }>(files: readonly T[], count: (file: T) => number): Record<string, number> {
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

function cycleDiagnostics(kind: string, groups: Record<string, number>): string[] {
  return [
    `${kind} file cycles (informational): SCCs=${size(groups)}, files=${sum(groups)}`,
    ...Object.keys(groups).map((group) => `  ${group}`),
  ];
}

/** Dozens of markers share one date: from two weeks before it everybody reads a warning, and only a month after it they stop a change. */
const COMPAT_WARNING_DAYS = 14, COMPAT_GRACE_DAYS = 30;

export function measure(files: readonly ScannedFile[], allPaths: readonly string[], toolComments: readonly CommentFile[] = [], now = new Date()): Metric[] {
  const known = new Set(allPaths);
  const exists = (path: string) => known.has(path);
  const graph = buildDomainGraph(files, exists);
  const cycles = stronglyConnectedComponents(graph);
  const foundation = [...FOUNDATION_DOMAINS, ...FOUNDATION_UTILITIES];
  const lib = files.filter((file) => file.path.startsWith("src/lib/"));
  const { staticRuntime, dynamic, typeOnly } = fileCycles(lib, exists);

  const largestCycle = asSet(cycles[0] ?? []);
  const cyclicDomains = asSet(cycles.flat());
  const pairs = asSet(mutualPairs(graph));
  const backEdges = layerBackEdges(graph, foundation, []);
  const platformBackEdges = layerBackEdges(graph, PLATFORM_DOMAINS, foundation);
  const { privateImports, unusedEntries } = domainEntryUsage(files, exists);
  const libReexportsPrisma = perFile(lib, (file) => Number(file.reexportsPrisma && libDomainOf(file.path) !== "db"));
  const auditTests = asSet(allPaths.filter((path) => isTestFile(path) && AUDIT_TEST_NAME.test(path)));
  const comments = [...files, ...toolComments];
  const auditComments = perFile(comments, file => file.auditCommentLines.length);
  const compatBefore = (days: number) => {
    const day = new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);
    return perFile(comments, file => file.compatDates.filter(date => date < day).length);
  };
  const expiredCompat = compatBefore(-COMPAT_GRACE_DAYS), dueCompat = compatBefore(COMPAT_WARNING_DAYS);
  const shims = perFile(files, file => Number(file.undatedReexportShim));
  const sizeFiles = files.filter(file => !OVERSIZED_EXEMPT.test(file.path));
  const oversized = perFile(sizeFiles, file => file.loc > OVERSIZED_LOC ? file.loc : 0);
  const oversizedFunctions = perFile(sizeFiles, file => file.oversizedFunctions.length);
  const longestFunctions = sizeFiles.flatMap(file => file.oversizedFunctions.map(fn => ({ ...fn, path: file.path })))
    .sort((a, b) => b.loc - a.loc)
    .slice(0, 10)
    .map(fn => `${fn.loc} lines  ${fn.path}:${fn.line} ${fn.name}`);
  const crossDomainReexports = perFile(lib.filter((file) => !INDEX_MODULE.test(file.path)), (file) => {
    const domain = libDomainOf(file.path);
    return file.forwardedExports.reduce((total, forward) => {
      const target = forward.dated ? null : resolveImport(file.path, forward.from, exists);
      const targetDomain = target === null ? null : libDomainOf(target);
      return targetDomain !== null && targetDomain !== domain ? total + forward.names : total;
    }, 0);
  });
  const effectFetchers = perFile(files, file => Number(file.effectCallsApiGet && UI_LAYER.test(file.path) && !RESOURCE_HOOK.test(file.path)));
  // What a second page folder needs lives in src/components; each importing file and folder it reaches into is counted.
  const crossPageImports: Record<string, number> = {};
  for (const file of files) {
    const from = pageFolderOf(file.path);
    if (from === null) continue;
    for (const specifier of file.imports) {
      const target = resolveImport(file.path, specifier, exists);
      const to = target === null ? null : pageFolderOf(target);
      if (to === null || to === from) continue;
      const item = `${file.path} -> ${to}`;
      crossPageImports[item] = (crossPageImports[item] ?? 0) + 1;
    }
  }

  return [
    { id: "cycles.largestScc", title: "domains in the largest src/lib import cycle", gate: "total", value: size(largestCycle), items: largestCycle },
    { id: "cycles.cyclicDomains", title: "src/lib domains inside any import cycle", gate: "total", value: size(cyclicDomains), items: cyclicDomains },
    { id: "cycles.mutualPairs", title: "src/lib domain pairs that import each other", gate: "set", value: size(pairs), items: pairs },
    {
      id: "cycles.staticRuntimeFileCycles", title: "src/lib files in static runtime import cycles", gate: "set",
      value: sum(staticRuntime), items: staticRuntime,
      diagnostics: cycleDiagnostics("Type-only", typeOnly),
    },
    { id: "cycles.dynamicRuntimeFileCycles", title: "src/lib cycles closed by dynamic imports", gate: "set", value: size(dynamic), items: dynamic },
    { id: "layers.foundationBackEdges", title: "foundation -> higher-layer domain edges (files per edge)", gate: "capped", value: size(backEdges), items: backEdges },
    { id: "layers.platformBackEdges", title: "platform -> domain or composition edges (files per edge)", gate: "capped", value: size(platformBackEdges), items: platformBackEdges },
    {
      id: "layers.privateDomainImports", title: "imports bypassing declared domain entry points (per caller and target)",
      gate: "capped", value: sum(privateImports), items: privateImports,
    },
    {
      id: "layers.unusedDomainEntries", title: "missing domain entries or entries without an external production caller",
      gate: "set", value: unusedEntries.size, items: asSet([...unusedEntries]),
    },
    { id: "layers.libReexportsPrisma", title: "src/lib files re-exporting prisma outside db", gate: "set", value: size(libReexportsPrisma), items: libReexportsPrisma },
    {
      id: "layers.crossPageImports", title: "imports from one page folder of src/app into another (per importing file and folder)",
      gate: "capped", value: sum(crossPageImports), items: crossPageImports,
    },
    { id: "hygiene.auditNamedTests", title: "test files named after an audit model/round/wave/shard", gate: "set", value: size(auditTests), items: auditTests },
    { id: "hygiene.auditComments", title: "audit references in source, test, tooling and Prisma schema comments", gate: "capped", value: sum(auditComments), items: auditComments },
    {
      id: "hygiene.expiredCompat", title: "compatibility markers a month past their UTC removal date", gate: "total", value: sum(expiredCompat), items: expiredCompat,
      warnings: sum(dueCompat) ? [`${sum(dueCompat)} compatibility markers have reached their removal date or will within two weeks. Remove what they keep: a month after the date they stop every change. In ${Object.keys(dueCompat).join(", ")}`] : [],
    },
    { id: "hygiene.undatedReexportShims", title: "pure re-export shims without a removal date", gate: "set", value: size(shims), items: shims },
    {
      id: "hygiene.crossDomainReexports", title: "names non-index src/lib files forward from another domain without a dated compat comment",
      gate: "capped", value: sum(crossDomainReexports), items: crossDomainReexports,
    },
    { id: "size.oversizedFiles", title: `production src/ files over ${OVERSIZED_LOC} lines (splits must reduce oversized LOC)`, gate: "capped", value: size(oversized), items: oversized },
    {
      id: "size.oversizedFunctions", title: `production src/ functions over ${OVERSIZED_FUNCTION_LOC} lines`,
      gate: "total", value: sum(oversizedFunctions), items: oversizedFunctions, diagnostics: longestFunctions,
    },
    { id: "legacy.useEffectApiGetFiles", title: "UI files where useEffect reaches api.get (use a resource hook)", gate: "set", value: size(effectFetchers), items: effectFetchers },
  ];
}
