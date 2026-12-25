import ts from "typescript";
import { resolveImport } from "./arch/graph";
import { collectImport, type ImportKind, scriptKindFor } from "./arch/scan";

function inspectModule(path: string, text: string, files: ReadonlySet<string>, known: ReadonlySet<string>) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, scriptKindFor(path));
  const client = source.statements.some(statement =>
    ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression) && statement.expression.text === "use client");
  const imports = new Set<string>();
  const groups = new Set<string>();
  function addDependency(specifier: string, kind: ImportKind) {
    if (kind === "typeOnly") return;
    const target = resolveImport(path, specifier, file => files.has(file));
    if (target && files.has(target)) imports.add(target);
  }
  function visit(node: ts.Node) {
    collectImport(node, addDependency);
    // Keys also arrive through props, label maps and helpers that take just the prefix.
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && node.text.includes(".")) {
      const group = node.text.slice(0, node.text.indexOf("."));
      if (known.has(group)) groups.add(group);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { client, imports, groups };
}

// The bell translates *Key parameters sent with a notification (notification/message.ts). Their literals
// and template heads live with the senders, outside the bell's imports.
function notificationGroups(files: ReadonlySet<string>, read: (path: string) => string, known: ReadonlySet<string>) {
  const groups = new Set<string>();
  for (const path of files) {
    if (!path.startsWith("src/lib/")) continue;
    const text = read(path);
    if (!path.startsWith("src/lib/notification/") && !text.includes("/notification/")) continue;
    for (const [, group] of text.matchAll(/\b\w+Key\s*[:=]\s*["'`](\w+)\./g)) {
      if (group && known.has(group)) groups.add(group);
    }
  }
  return groups;
}

/** A server entry can reach a client component through other server components. Only the client subtree needs copy. */
export function browserLocaleGroups(files: ReadonlySet<string>, read: (path: string) => string, known: ReadonlySet<string>) {
  const modules = new Map<string, ReturnType<typeof inspectModule>>();
  const roots = new Map<string, string[]>([["shell", []]]);
  for (const path of files) {
    const route = /^src\/app\/(.*\/)?(page|layout|template|loading|error|not-found|default)\.[jt]sx?$/.exec(path);
    if (!route) continue;
    // Both / and /dashboard render DashboardContent. Root loading and error views belong to the shared layout.
    const part = route[1]?.split("/")[0] || (route[2] === "page" ? "dashboard" : "shell");
    if (!roots.has(part)) roots.set(part, []);
    roots.get(part)!.push(path);
  }

  const parts = new Map<string, Set<string>>();
  for (const [part, entries] of roots) {
    const groups = part === "shell" ? notificationGroups(files, read, known) : new Set<string>();
    const server = new Set<string>();
    const client = new Set<string>();
    function walk(path: string, inClient: boolean) {
      let info = modules.get(path);
      if (!info) {
        info = inspectModule(path, read(path), files, known);
        modules.set(path, info);
      }
      // Shared helpers can be reached on both sides of the client boundary.
      const browser = inClient || info.client;
      const seen = browser ? client : server;
      if (seen.has(path)) return;
      seen.add(path);
      if (browser) for (const group of info.groups) groups.add(group);
      for (const dependency of info.imports) walk(dependency, browser);
    }
    for (const entry of entries) walk(entry, false);
    if (part !== "shell") for (const group of parts.get("shell")!) groups.delete(group);
    if (part === "shell" || groups.size) parts.set(part, groups);
  }
  return parts;
}
