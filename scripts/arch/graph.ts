/**
 * Domain and file import graphs over `src/lib` for the architecture ratchet.
 *
 * A domain is a directory under `src/lib` (`src/lib/storage/**` is `storage`) or a
 * root file (`src/lib/type-guards.ts` is `type-guards`).
 * All imports couple domains. File cycles distinguish runtime and type dependencies.
 */
import { posix } from "node:path";
import { DOMAIN_PUBLIC_ENTRIES, PUBLIC_ENTRY_PATHS } from "./entries";
import type { FileFacts, ImportKind } from "./scan";

export type DomainGraph = Map<string, Map<string, Set<string>>>;

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const INDEX_SUFFIXES = EXTENSIONS.map((extension) => `/index${extension}`);
const RESOLVE_SUFFIXES = ["", ...EXTENSIONS, ...INDEX_SUFFIXES];

/** Repo-relative target of a `@/` or relative specifier; null for packages. Unresolvable paths are returned as written. */
export function resolveImport(from: string, specifier: string, exists: (path: string) => boolean): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = posix.join("src", specifier.slice(2));
  else if (specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../")) {
    base = posix.join(posix.dirname(from), specifier);
  } else return null;
  // An explicit directory import (./, .., @/lib/foo/) must bypass a sibling foo.ts.
  const suffixes = /(?:^|\/)\.{0,2}$/.test(specifier) ? INDEX_SUFFIXES : RESOLVE_SUFFIXES;
  base = base.replace(/\/$/, "");
  for (const suffix of suffixes) if (exists(base + suffix)) return base + suffix;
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
  return match[1]!.replace(/\.(?:[cm]?[jt]sx?)$/, "");
}

/** Check both sides of the public API in one pass over production imports. */
export function domainEntryUsage(
  files: ReadonlyArray<{ path: string; imports: readonly string[] }>,
  exists: (path: string) => boolean,
) {
  const privateImports: Record<string, number> = {};
  const unusedEntries = new Set(PUBLIC_ENTRY_PATHS);
  for (const file of files) {
    const from = libDomainOf(file.path);
    for (const specifier of file.imports) {
      const target = resolveImport(file.path, specifier, exists);
      if (!target) continue;
      const domain = libDomainOf(target);
      if (!domain || domain === from || !DOMAIN_PUBLIC_ENTRIES.has(domain)) continue;
      if (PUBLIC_ENTRY_PATHS.has(target)) {
        // An unresolved explicit path is returned verbatim by resolveImport.
        if (exists(target)) unusedEntries.delete(target);
        continue;
      }
      const edge = `${file.path} -> ${target}`;
      privateImports[edge] = (privateImports[edge] ?? 0) + 1;
    }
  }
  return { privateImports, unusedEntries };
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

/** Tarjan's algorithm returns cyclic components, including direct self-imports, largest first. */
export function stronglyConnectedComponents(graph: ReadonlyMap<string, ReadonlyMap<string, unknown> | ReadonlySet<string>>): string[][] {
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
    if (component.length > 1 || graph.get(node)?.has(node)) components.push(component.sort());
  };
  for (const node of [...graph.keys()].sort()) if (!index.has(node)) connect(node);
  return components.sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
}

/** Add lazy and type edges in turn so diagnostics include cycles closed by just one such edge. */
export function fileCycles(
  files: ReadonlyArray<{ path: string } & Pick<FileFacts, "importsByKind">>,
  exists: (path: string) => boolean,
) {
  const graph = new Map(files.map(({ path }) => [path, new Set<string>()]));
  const addImports = (kind: ImportKind): Record<string, number> => {
    for (const file of files) {
      const edges = graph.get(file.path)!;
      for (const specifier of file.importsByKind[kind]) {
        const target = resolveImport(file.path, specifier, exists);
        if (target && graph.has(target)) edges.add(target);
      }
    }
    // Tarjan sorts members, so the key identifies the entire SCC regardless of traversal order.
    return Object.fromEntries(stronglyConnectedComponents(graph).map((group) => [group.join(" | "), group.length]));
  };
  const added = (current: Record<string, number>, previous: Record<string, number>) =>
    Object.fromEntries(Object.entries(current).filter(([group]) => !Object.hasOwn(previous, group)));

  const staticRuntime = addImports("static");
  const runtime = addImports("dynamic");
  const all = addImports("typeOnly");
  return { staticRuntime, dynamic: added(runtime, staticRuntime), typeOnly: added(all, runtime) };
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
