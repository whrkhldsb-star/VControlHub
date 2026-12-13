/**
 * Which permissions each exported HTTP method of a route handler enforces.
 *
 * A route file can guard GET and leave DELETE open, so a file-level list of
 * permission literals cannot show whether every method is protected. This
 * walks each exported method, including methods re-exported from sibling
 * modules and the local or `@/app` helpers a method delegates to, and collects
 * the permission literals passed to enforcement calls: `withApiRoute` and
 * `enforceApiGuard` options, `requirePermission`, `sessionHasPermission`,
 * `verifyBearerToken` and other `*Permission*` checks. Domain modules under
 * `@/lib` are not followed; a route that delegates its check there must name
 * the permission in the route module.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];
export type MethodPermissions = Partial<Record<HttpMethod, string[]>>;

/** Calls whose options (by argument index) carry the route's permission requirement. */
const OPTION_ENFORCERS: Record<string, number> = { withApiRoute: 1, enforceApiGuard: 1 };
/** Other checks take the permission among their arguments. */
const ENFORCER_NAME = /permission/i;
/** Guard options can be built before they reach the guard, for example by a local wrapper. */
const PERMISSION_KEYS = new Set(["permission", "permissions", "optionalTokenPermissions"]);

type Binding = { kind: "node"; node: ts.Node } | { kind: "import"; from: string; name: string };
type Module = { file: string; locals: Map<string, Binding>; exports: Map<string, Binding> };

const isExported = (node: ts.Node) =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

function calleeName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

const propertyName = (name: ts.PropertyName) => (ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined);

export class RouteMethodAnalyzer {
  private readonly modules = new Map<string, Module | null>();
  private readonly results = new Map<ts.Node, Set<string>>();
  private readonly active = new Set<ts.Node>();
  /** Set when a visit met a node that is still being visited, so its result may be partial. */
  private truncated = false;

  constructor(
    private readonly root: string,
    private readonly vocabulary: ReadonlySet<string>,
    private readonly read: (file: string) => string | undefined = (file) => (existsSync(file) ? readFileSync(file, "utf8") : undefined),
  ) {}

  /** Exported methods of a route module and the permissions each enforces, sorted. Undefined when unreadable. */
  methodPermissions(routeFile: string): MethodPermissions | undefined {
    const unit = this.load(resolve(this.root, routeFile));
    if (!unit) return undefined;
    const result: MethodPermissions = {};
    for (const method of HTTP_METHODS) {
      const target = this.exportTarget(unit, method, new Set());
      if (target) result[method] = [...this.collectNode(target.module, target.node)].sort();
    }
    return result;
  }

  private load(file: string): Module | null {
    if (this.modules.has(file)) return this.modules.get(file)!;
    const text = this.read(file);
    const unit = text === undefined ? null : this.parse(file, text);
    this.modules.set(file, unit);
    return unit;
  }

  private parse(file: string, text: string): Module {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const locals = new Map<string, Binding>();
    const exports = new Map<string, Binding>();
    const local = (name: string, binding: Binding, exported: boolean) => {
      locals.set(name, binding);
      if (exported) exports.set(name, binding);
    };
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        local(statement.name.text, { kind: "node", node: statement }, isExported(statement));
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer) {
            local(declaration.name.text, { kind: "node", node: declaration.initializer }, isExported(statement));
          }
        }
      } else if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && !statement.importClause?.isTypeOnly) {
        const from = statement.moduleSpecifier.text;
        const clause = statement.importClause;
        if (clause?.name) locals.set(clause.name.text, { kind: "import", from, name: "default" });
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            if (!element.isTypeOnly) locals.set(element.name.text, { kind: "import", from, name: (element.propertyName ?? element.name).text });
          }
        }
      }
    }
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || statement.isTypeOnly || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
      const from = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
      for (const element of statement.exportClause.elements) {
        if (element.isTypeOnly) continue;
        const name = (element.propertyName ?? element.name).text;
        const binding: Binding | undefined = from ? { kind: "import", from, name } : locals.get(name);
        if (binding) exports.set(element.name.text, binding);
      }
    }
    return { file, locals, exports };
  }

  /** Relative modules and route modules under `@/app` are followed; domain code is not. */
  private resolveModule(from: string, specifier: string): string | undefined {
    let base: string;
    if (specifier.startsWith(".")) base = resolve(dirname(from), specifier);
    else if (specifier.startsWith("@/app/")) base = join(this.root, "src", specifier.slice(2));
    else return undefined;
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
      if (/\.tsx?$/.test(candidate) && this.read(candidate) !== undefined) return candidate;
    }
    return undefined;
  }

  private bindingTarget(unit: Module, binding: Binding, seen: Set<string>): { module: Module; node: ts.Node } | undefined {
    if (binding.kind === "node") return { module: unit, node: binding.node };
    const file = this.resolveModule(unit.file, binding.from);
    const target = file ? this.load(file) : null;
    return target ? this.exportTarget(target, binding.name, seen) : undefined;
  }

  private exportTarget(unit: Module, name: string, seen: Set<string>): { module: Module; node: ts.Node } | undefined {
    const key = `${unit.file}\0${name}`;
    const binding = unit.exports.get(name);
    if (!binding || seen.has(key)) return undefined;
    seen.add(key);
    return this.bindingTarget(unit, binding, seen);
  }

  private resolveIdentifier(unit: Module, name: string) {
    const binding = unit.locals.get(name);
    return binding ? this.bindingTarget(unit, binding, new Set()) : undefined;
  }

  /** Permissions enforced by code reachable from `node`. A cycle contributes nothing new. */
  private collectNode(unit: Module, node: ts.Node): Set<string> {
    const cached = this.results.get(node);
    if (cached) return cached;
    const found = new Set<string>();
    if (this.active.has(node)) {
      this.truncated = true;
      return found;
    }
    const outer = this.truncated;
    this.truncated = false;
    this.active.add(node);
    const visit = (current: ts.Node): void => {
      if (ts.isCallExpression(current)) {
        const name = calleeName(current.expression);
        const optionIndex = name === undefined ? undefined : OPTION_ENFORCERS[name];
        const args = optionIndex !== undefined ? current.arguments.slice(optionIndex, optionIndex + 1)
          : name !== undefined && ENFORCER_NAME.test(name) ? current.arguments : [];
        for (const argument of args) this.literals(unit, argument, found, new Set());
      }
      if (ts.isPropertyAssignment(current) && PERMISSION_KEYS.has(propertyName(current.name) ?? "")) {
        this.literals(unit, current.initializer, found, new Set());
      }
      // Delegated handlers, local wrappers and option constants are reachable code.
      if (ts.isIdentifier(current) && !this.isDeclarationName(current)) {
        const target = this.resolveIdentifier(unit, current.text);
        if (target) for (const permission of this.collectNode(target.module, target.node)) found.add(permission);
      }
      ts.forEachChild(current, visit);
    };
    visit(node);
    this.active.delete(node);
    // A result cut short by a cycle is complete only for the visit that started the cycle.
    if (!this.truncated) this.results.set(node, found);
    this.truncated ||= outer;
    return found;
  }

  /** Permission literals in an enforcement argument, through constants it names. Handlers are walked as code instead. */
  private literals(unit: Module, node: ts.Node, out: Set<string>, seen: Set<ts.Node>): void {
    if (seen.has(node) || this.isCode(node)) return;
    seen.add(node);
    if (ts.isStringLiteralLike(node) && this.vocabulary.has(node.text)) out.add(node.text);
    if (ts.isIdentifier(node) && !this.isDeclarationName(node)) {
      const target = this.resolveIdentifier(unit, node.text);
      if (target) this.literals(target.module, target.node, out, seen);
    }
    ts.forEachChild(node, (child) => this.literals(unit, child, out, seen));
  }

  private isCode(node: ts.Node): boolean {
    return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);
  }

  private isDeclarationName(node: ts.Identifier): boolean {
    const parent = node.parent;
    return (ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent) || ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent) || ts.isPropertySignature(parent) ||
      ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && (parent as { name?: ts.Node }).name === node;
  }
}
