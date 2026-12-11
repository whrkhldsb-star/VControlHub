/**
 * Domain-level import graph over `src/lib/<domain>` for the architecture ratchet.
 *
 * A domain is a directory under `src/lib` (`src/lib/storage/**` is `storage`) or a
 * root file (`src/lib/db.ts` is `db`, `src/lib/rate-limit-store.ts` is `rate-limit`).
 * Type-only imports count: they couple domains as much as value imports do.
 */
import { posix } from "node:path";

export type DomainGraph = Map<string, Map<string, Set<string>>>;

/** Root files of `src/lib` that belong to another root domain. */
const ROOT_FILE_DOMAINS: Readonly<Record<string, string>> = { "rate-limit-store": "rate-limit" };

const RESOLVE_SUFFIXES = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"];

/** Repo-relative target of a `@/` or relative specifier; null for packages. Unresolvable paths are returned as written. */
export function resolveImport(from: string, specifier: string, exists: (path: string) => boolean): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = `src/${specifier.slice(2)}`;
  else if (specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../")) {
    base = posix.normalize(posix.join(posix.dirname(from), specifier));
  } else return null;
  for (const suffix of RESOLVE_SUFFIXES) if (exists(base + suffix)) return base + suffix;
  const jsExtension = /^(.*)\.(?:js|jsx|mjs|cjs)$/.exec(base);
  if (jsExtension) {
    for (const suffix of [".ts", ".tsx", ".mts", ".cts"]) if (exists(jsExtension[1] + suffix)) return jsExtension[1] + suffix;
  }
  return base;
}

export function libDomainOf(path: string): string | null {
  const match = /^src\/lib\/([^/]+)(\/.+)?$/.exec(path);
  if (!match) return null;
  if (match[2]) return match[1]!;
  const name = match[1]!.replace(/\.(?:[cm]?[jt]sx?)$/, "");
  return ROOT_FILE_DOMAINS[name] ?? name;
}

export function buildDomainGraph(
  files: ReadonlyArray<{ path: string; imports: readonly string[] }>,
  exists: (path: string) => boolean,
): DomainGraph {
  const graph: DomainGraph = new Map();
  for (const file of files) {
    const from = libDomainOf(file.path);
    if (!from) continue;
    if (!graph.has(from)) graph.set(from, new Map());
    for (const specifier of file.imports) {
      const target = resolveImport(file.path, specifier, exists);
      const to = target ? libDomainOf(target) : null;
      if (!to || to === from) continue;
      const edges = graph.get(from)!;
      if (!edges.has(to)) edges.set(to, new Set());
      edges.get(to)!.add(file.path);
    }
  }
  return graph;
}

/** Tarjan's algorithm; returns only components with more than one domain, largest first. */
export function stronglyConnectedComponents(graph: DomainGraph): string[][] {
  const index = new Map<string, number>();
  const lowLink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;
  const connect = (node: string): void => {
    index.set(node, counter);
    lowLink.set(node, counter);
    counter++;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node)?.keys() ?? []) {
      if (!index.has(next)) {
        connect(next);
        lowLink.set(node, Math.min(lowLink.get(node)!, lowLink.get(next)!));
      } else if (onStack.has(next)) {
        lowLink.set(node, Math.min(lowLink.get(node)!, index.get(next)!));
      }
    }
    if (lowLink.get(node) !== index.get(node)) return;
    const component: string[] = [];
    let member: string | undefined;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    if (component.length > 1) components.push(component.sort());
  };
  for (const node of [...graph.keys()].sort()) if (!index.has(node)) connect(node);
  return components.sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
}

/** Domain pairs that import each other directly, as `a <-> b` with a < b. */
export function mutualPairs(graph: DomainGraph): string[] {
  const pairs: string[] = [];
  for (const [from, edges] of graph) {
    for (const to of edges.keys()) {
      if (from < to && graph.get(to)?.has(from)) pairs.push(`${from} <-> ${to}`);
    }
  }
  return pairs.sort();
}

/** Edges leaving `sources` for any domain outside `allowed`, as `from -> to` mapped to the number of importing files. */
export function layerBackEdges(graph: DomainGraph, sources: readonly string[], allowed: readonly string[]): Record<string, number> {
  const permitted = new Set([...sources, ...allowed]);
  const edges: Record<string, number> = {};
  for (const from of sources) {
    for (const [to, importers] of graph.get(from) ?? []) {
      if (!permitted.has(to)) edges[`${from} -> ${to}`] = importers.size;
    }
  }
  return edges;
}
