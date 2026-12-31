/**
 * Analyze each exported handler once. RBAC needs every permission the handler
 * checks, including conditional branches. OpenAPI needs the entry requirements:
 * all groups are required, and any one permission in a group suffices.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];
export type MethodPermissions = Partial<Record<HttpMethod, string[]>>;
type MethodAnalysis = {
  methodPermissions: MethodPermissions;
  methodPermissionGroups: Partial<Record<HttpMethod, string[][]>>;
};

const permissionArgs = new Map([
  ["requirePermission", 0], ["requireApiPermission", 0], ["sessionHasPermission", 1],
  ["verifyBearerToken", 1], ["authenticateBearerForPermissions", 1],
]);
const handlerArgs = new Map([
  ["withApiRoute", 2], ["withApiCopyLocale", 1], ["withServerInUse", 1], ["withServerExclusive", 1],
]);

type Target = { unit: Module; node: ts.Node };
type PermissionQuery = "options" | "check" | "value" | { property: string; inherited?: string[] };
type Binding =
  | { kind: "node"; node: ts.Node; unit?: Module }
  | { kind: "import"; from: string; name: string }
  | { kind: "unresolved" };
type Module = {
  file: string;
  locals: Map<string, Binding>;
  exports: Map<string, Binding>;
  stars: string[];
  checker: ts.TypeChecker;
  bindings: Map<ts.Declaration, Binding>;
};

/** Resolve lexical declarations before matching an import, including calls before a local declaration. */
function bindingAt(unit: Module, name: ts.Identifier): Binding | undefined {
  const symbol = ts.isShorthandPropertyAssignment(name.parent)
    ? unit.checker.getShorthandAssignmentValueSymbol(name.parent)
    : unit.checker.getSymbolAtLocation(name);
  const declaration = symbol?.valueDeclaration;
  if (!declaration) return unit.locals.get(name.text);
  const known = unit.bindings.get(declaration);
  if (known) return known;
  const node = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  const binding: Binding = node ? { kind: "node", node } : { kind: "unresolved" };
  unit.bindings.set(declaration, binding);
  return binding;
}

function helperName(unit: Module, call: ts.CallExpression): string {
  if (!ts.isIdentifier(call.expression)) return "";
  const name = call.expression.text;
  const binding = bindingAt(unit, call.expression);
  if (!binding) return name;
  return binding.kind === "import" && binding.from.startsWith("@/lib/") ? binding.name : "";
}

function isFunction(node: ts.Node): node is ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression {
  return ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

export class RouteMethodAnalyzer {
  private readonly modules = new Map<string, Module | null>();

  constructor(
    private readonly root: string,
    private readonly vocabulary: ReadonlySet<string>,
    private readonly read: (file: string) => string | undefined = (file) => (existsSync(file) ? readFileSync(file, "utf8") : undefined),
  ) {}

  methodPermissions(routeFile: string): MethodPermissions | undefined {
    return this.analyze(routeFile)?.methodPermissions;
  }

  analyze(routeFile: string): MethodAnalysis | undefined {
    const unit = this.load(resolve(this.root, routeFile));
    if (!unit) return undefined;
    const methodPermissions: MethodPermissions = {};
    const methodPermissionGroups: MethodAnalysis["methodPermissionGroups"] = {};
    for (const method of HTTP_METHODS) {
      const binding = unit.exports.get(method);
      if (!binding) continue;
      const target = this.target(unit, binding);
      if (!target) {
        const from = binding.kind === "import" ? ` from "${binding.from}"` : "";
        throw new Error(`${routeFile}: cannot resolve exported HTTP method ${method}${from}`);
      }
      const { checked, groups } = this.collect(target);
      methodPermissions[method] = [...checked].sort();
      methodPermissionGroups[method] = groups;
    }
    return { methodPermissions, methodPermissionGroups };
  }

  private load(file: string): Module | null {
    if (this.modules.has(file)) return this.modules.get(file)!;
    const text = this.read(file);
    const unit = text === undefined ? null : this.parse(file, text);
    this.modules.set(file, unit);
    if (!unit) return null;
    for (const from of unit.stars) {
      const other = this.resolveModule(file, from);
      if (!other) throw new Error(`${file}: cannot resolve export * from "${from}"`);
      for (const name of other.exports.keys()) {
        if (name !== "default" && !unit.exports.has(name)) unit.exports.set(name, { kind: "import", from, name });
      }
    }
    return unit;
  }

  private parse(file: string, text: string): Module {
    const source = ts.createSourceFile(file.replaceAll("\\", "/"), text, ts.ScriptTarget.Latest, true);
    const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] };
    const checker = ts.createProgram([source.fileName], options, {
      ...ts.createCompilerHost(options),
      getSourceFile: path => path === source.fileName ? source : undefined,
    }).getTypeChecker();
    const locals = new Map<string, Binding>();
    const exports = new Map<string, Binding>();
    const stars: string[] = [];
    for (const statement of source.statements) {
      const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
      const exported = modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
      if (ts.isFunctionDeclaration(statement)) {
        const binding: Binding = { kind: "node", node: statement };
        if (statement.name) locals.set(statement.name.text, binding);
        if (modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) exports.set("default", binding);
        else if (exported && statement.name) exports.set(statement.name.text, binding);
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const names = ts.isIdentifier(declaration.name) ? [declaration.name] : declaration.name.elements
            .flatMap(element => ts.isBindingElement(element) && ts.isIdentifier(element.name) ? [element.name] : []);
          const binding: Binding = ts.isIdentifier(declaration.name) && declaration.initializer
            ? { kind: "node", node: declaration.initializer } : { kind: "unresolved" };
          for (const name of names) {
            locals.set(name.text, binding);
            if (exported) exports.set(name.text, binding);
          }
        }
      } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
        exports.set("default", { kind: "node", node: statement.expression });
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
      if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
      const from = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
      if (!statement.exportClause) {
        if (from) stars.push(from);
      } else if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (element.isTypeOnly) continue;
          const name = (element.propertyName ?? element.name).text;
          const binding = from ? { kind: "import" as const, from, name } : locals.get(name);
          exports.set(element.name.text, binding ?? { kind: "unresolved" });
        }
      } else {
        exports.set(statement.exportClause.name.text, { kind: "unresolved" });
      }
    }
    return { file, locals, exports, stars, checker, bindings: new Map() };
  }

  /** Resolve route helpers and the declarative guards shared by REST and the assistants. */
  private resolveModule(file: string, specifier: string): Module | undefined {
    let base: string;
    if (specifier.startsWith(".")) base = resolve(dirname(file), specifier);
    else if (specifier.startsWith("@/app/") || specifier === "@/lib/operations/access") base = join(this.root, "src", specifier.slice(2));
    else return undefined;
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
      if (!/\.tsx?$/.test(candidate)) continue;
      const unit = this.load(candidate);
      if (unit) return unit;
    }
    return undefined;
  }

  private target(unit: Module, binding?: Binding, seen = new Set<Binding>()): Target | undefined {
    if (!binding || binding.kind === "unresolved" || seen.has(binding)) return;
    seen.add(binding);
    if (binding.kind === "node") return this.value(binding.unit ?? unit, binding.node, seen);
    const other = this.resolveModule(unit.file, binding.from);
    if (other) return this.target(other, other.exports.get(binding.name), seen);
  }

  private value(unit: Module, node?: ts.Node, seen?: Set<Binding>): Target | undefined {
    if (!node) return;
    if (ts.isIdentifier(node)) return this.target(unit, bindingAt(unit, node), seen);
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
      return this.value(unit, node.expression, seen);
    }
    return { unit, node };
  }

  private staticKey(scope: Module, expression: ts.Node | undefined, seen = new Set<ts.Node>()): string | undefined {
    const target = this.value(scope, expression);
    if (!target || seen.has(target.node)) return undefined;
    const { unit, node } = target;
    const trail = new Set(seen).add(node);
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
    const resolveProperty = (objExpr: ts.Node, propName: string): string | undefined => {
      const obj = this.value(unit, objExpr);
      if (!obj || !ts.isObjectLiteralExpression(obj.node) || trail.has(obj.node)) return undefined;
      let resolved: string | undefined;
      for (const property of obj.node.properties) {
        if (ts.isSpreadAssignment(property)) {
          resolved = resolveProperty(property.expression, propName);
          continue;
        }
        const key = ts.isComputedPropertyName(property.name) ? this.staticKey(obj.unit, property.name.expression, trail) :
          (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) || ts.isNumericLiteral(property.name)) ? property.name.text : undefined;
        if (key === undefined) {
          resolved = undefined;
          continue;
        }
        if (key !== propName) continue;
        const val = ts.isPropertyAssignment(property) ? property.initializer :
          ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
        resolved = this.staticKey(obj.unit, val, trail);
      }
      return resolved;
    };
    if (ts.isPropertyAccessExpression(node)) return resolveProperty(node.expression, node.name.text);
    if (ts.isElementAccessExpression(node)) {
      const key = this.staticKey(unit, node.argumentExpression, trail);
      return key !== undefined ? resolveProperty(node.expression, key) : undefined;
    }
    return undefined;
  }

  private permissions(scope: Module, expression: ts.Node | undefined, query: PermissionQuery, seen = new Set<ts.Node>()): string[] {
    const target = this.value(scope, expression);
    if (!target || seen.has(target.node)) return [];
    const { unit, node } = target;
    const trail = new Set(seen).add(node);
    if (ts.isConditionalExpression(node)) {
      const left = this.permissions(unit, node.whenTrue, query, trail);
      const right = this.permissions(unit, node.whenFalse, query, trail);
      return left.length && right.length ? [...new Set([...left, ...right])] : [];
    }
    if (query === "check") {
      if (!ts.isCallExpression(node) || helperName(unit, node) !== "sessionHasPermission") return [];
      return this.permissions(unit, node.arguments[1], "value", trail);
    }
    if (query === "options") {
      const single = this.permissions(unit, node, { property: "permission" }, seen);
      return single.length ? single : this.permissions(unit, node, { property: "permissions" }, seen);
    }
    if (typeof query === "object") {
      if (!ts.isObjectLiteralExpression(node)) return [];
      // A spread inherits earlier properties only where it provably has no replacement.
      let group = query.inherited ?? [];
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          group = this.permissions(unit, property.expression, { property: query.property, inherited: group }, trail);
          continue;
        }
        const key = ts.isComputedPropertyName(property.name) ? this.staticKey(unit, property.name.expression) :
          (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) || ts.isNumericLiteral(property.name)) ? property.name.text : undefined;
        if (key === undefined) {
          group = [];
          continue;
        }
        if (key !== query.property) continue;
        const value = ts.isPropertyAssignment(property) ? property.initializer :
          ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
        group = this.permissions(unit, value, "value", trail);
      }
      return group;
    }
    if (ts.isStringLiteralLike(node) && this.vocabulary.has(node.text)) return [node.text];
    if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(element => this.permissions(unit, element, "value", trail));
    if (ts.isPropertyAccessExpression(node)) return this.permissions(unit, node.expression, { property: node.name.text }, trail);
    if (ts.isElementAccessExpression(node)) {
      const key = this.staticKey(unit, node.argumentExpression);
      if (key !== undefined) {
        return this.permissions(unit, node.expression, { property: key }, trail);
      }
      const object = this.value(unit, node.expression);
      if (!object || !ts.isObjectLiteralExpression(object.node)) return [];
      const keys = new Set<string>();
      for (const property of object.node.properties) {
        if (ts.isSpreadAssignment(property)) return [];
        const propKey = ts.isComputedPropertyName(property.name) ? this.staticKey(object.unit, property.name.expression) :
          (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) || ts.isNumericLiteral(property.name)) ? property.name.text : undefined;
        if (propKey === undefined) return [];
        keys.add(propKey);
      }
      return [...keys].flatMap(propKey => this.permissions(object.unit, object.node, { property: propKey }, trail));
    }
    return [];
  }

  private collect(entry: Target) {
    const checked = new Set<string>();
    const groups: string[][] = [];
    const active = new Set<ts.Node>();
    const record = (permissions: string[], required: boolean) => {
      for (const permission of permissions) checked.add(permission);
      if (required && permissions.length && !groups.some(group => group.join() === permissions.join())) groups.push(permissions);
    };

    // Carry arguments into local wrappers so a permission is credited only if
    // the wrapper actually forwards it to a guard.
    const invoke = (target: Target | undefined, required: boolean, caller?: Module, args?: readonly ts.Expression[]) => {
      if (!target || !isFunction(target.node) || !target.node.body || active.has(target.node)) return;
      const { unit, node } = target;
      const scope = { ...unit, bindings: new Map(unit.bindings) };
      node.parameters.forEach((parameter, index) => {
        if (!ts.isIdentifier(parameter.name)) return;
        const argument = args?.[index];
        scope.bindings.set(parameter, argument ? { kind: "node", node: argument, unit: caller } : { kind: "unresolved" });
      });
      active.add(node);
      visit(scope, target.node.body, required);
      active.delete(node);
    };

    const visit = (unit: Module, node: ts.Node, required: boolean): void => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isIfStatement(node)) {
        // An early rejection at handler scope adds an entry requirement. A
        // branch that only gates a field or an optional operation does not.
        const condition = node.expression;
        const first = ts.isBlock(node.thenStatement) ? node.thenStatement.statements[0] : node.thenStatement;
        if (first && (ts.isThrowStatement(first) || ts.isReturnStatement(first)) &&
            ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken) {
          record(this.permissions(unit, condition.operand, "check"), required);
        }
        required = false;
      }
      if (ts.isIterationStatement(node, false) || ts.isSwitchStatement(node) || ts.isConditionalExpression(node)) required = false;
      if (ts.isCallExpression(node)) {
        const name = helperName(unit, node);
        const args = node.arguments;
        if (name === "withApiRoute") record(this.permissions(unit, args[1], "options"), required);
        if (name === "enforceApiGuard") record(this.permissions(unit, args[0], { property: "permission" }), required);
        const index = permissionArgs.get(name);
        if (index !== undefined) {
          record(this.permissions(unit, args[index], "value"), required && name !== "sessionHasPermission");
        }
        const handler = handlerArgs.get(name);
        if (handler !== undefined) invoke(this.value(unit, args[handler]), required);
        // Other callbacks can check access conditionally, e.g. when serving a private image.
        args.forEach((argument, index) => {
          if (index !== handler && isFunction(argument)) invoke({ unit, node: argument }, false);
        });
        if (!name) invoke(this.value(unit, node.expression), required, unit, args);
      }
      ts.forEachChild(node, child => visit(unit, child, required));
    };

    if (isFunction(entry.node)) invoke(entry, true);
    else visit(entry.unit, entry.node, true);
    return { checked, groups };
  }
}
