import { resolve } from "node:path";
import ts from "typescript";

type Operation = { method: string; path: string };
type InputHint = { body?: string; query?: string };

function propertyType(checker: ts.TypeChecker, node: ts.Node, type: ts.Type | undefined, key: string) {
  const property = type?.getProperty(key);
  return property && checker.getTypeOfSymbolAtLocation(property, node);
}

function alternatives(parts: Iterable<string>): string {
  const values = new Set(parts);
  if (values.has("true") && values.has("false")) {
    values.delete("true");
    values.delete("false");
    values.add("boolean");
  }
  return [...values].sort().join(" | ");
}

function fieldName(name: string) {
  return /^[a-zA-Z_$][\w$]*$/.test(name) ? name : JSON.stringify(name);
}

/** Render JSON shapes only. Printing a TypeScript alias can expose an import path, or differ across checkouts. */
function schemaHint(checker: ts.TypeChecker, node: ts.Node, schema: ts.Type, keys?: Set<string>) {
  const input = propertyType(checker, node, schema, "_input");
  const output = propertyType(checker, node, schema, "_output");

  function format(type: ts.Type | undefined, result?: ts.Type, depth = 0): string {
    if (!type || depth > 12) return "";
    if (type.flags & ts.TypeFlags.String) return "string";
    if (type.flags & ts.TypeFlags.Number) return "number";
    if (type.flags & ts.TypeFlags.Boolean) return "boolean";
    if (type.flags & ts.TypeFlags.Null) return "null";
    if (type.flags & ts.TypeFlags.BooleanLiteral) return checker.typeToString(type);
    if (type.isStringLiteral() || type.isNumberLiteral()) return JSON.stringify(type.value);
    if (type.isUnion()) return alternatives(type.types.map(t => format(t, result, depth)).filter(Boolean));
    // Coercion and preprocessing often declare unknown input. Only a scalar output is a useful wire hint.
    if (type.flags & ts.TypeFlags.Unknown && result) {
      const scalar = result.getNonNullableType();
      if (scalar.getSymbol()?.name === "Date") return "string";
      if (scalar.flags & (ts.TypeFlags.String | ts.TypeFlags.Number | ts.TypeFlags.Boolean)) {
        return format(scalar) + (result.isUnion() && result.types.some(t => t.flags & ts.TypeFlags.Null) ? " | null" : "");
      }
      return "";
    }
    // TypeScript distributes discriminated unions over intersections. Print the combined fields of each variant.
    const objectShape = type.isIntersection() ? type.types.every(t => t.flags & ts.TypeFlags.Object) : type.flags & ts.TypeFlags.Object;
    if (!objectShape || type.isClass() || type.getCallSignatures().length) return "";
    if (checker.isArrayType(type)) {
      const element = type.getNumberIndexType();
      const item = format(element, result?.getNumberIndexType(), depth + 1);
      if (!item) return "";
      return element?.isUnion() && item.includes(" | ") ? `(${item})[]` : `${item}[]`;
    }
    const index = type.getStringIndexType();
    if (index) {
      if (index.flags & ts.TypeFlags.Never) return "{}";
      const value = format(index, result?.getStringIndexType(), depth + 1);
      return value && `Record<string, ${value}>`;
    }
    const required: string[] = [];
    const optional: string[] = [];
    for (const prop of type.getProperties()) {
      if (prop.name.startsWith("__@")) continue;
      const field = checker.getTypeOfSymbolAtLocation(prop, node);
      const value = format(field, propertyType(checker, node, result, prop.name), depth + 1);
      if (!value) continue;
      if (depth === 0) keys?.add(prop.name);
      const name = fieldName(prop.name);
      if (prop.flags & ts.SymbolFlags.Optional) optional.push(`${name}?: ${value}`);
      else required.push(`${name}: ${value}`);
    }
    const fields = [...required.sort(), ...optional.sort()];
    return fields.length ? `{ ${fields.join("; ")} }` : "";
  }

  return format(input, output);
}

function declaration(checker: ts.TypeChecker, symbol?: ts.Symbol) {
  if (!symbol) return;
  return (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration;
}

function handlerInputs(checker: ts.TypeChecker, handler: ts.Declaration): InputHint {
  const bodies = new Set<string>();
  const queries = new Set<string>();
  const typedKeys = new Set<string>();
  const manual = new Map<string, string>();
  const visited = new Set<ts.Node>();

  function capture(key: "body" | "query", schema: ts.Type | undefined, node: ts.Node) {
    if (!schema) return;
    const hint = schemaHint(checker, node, schema, key === "query" ? typedKeys : undefined);
    if (!hint) return;
    if (key === "body") bodies.add(hint);
    else queries.add(hint);
  }

  function inspect(call: ts.CallExpression, request?: ts.ParameterDeclaration) {
    const { expression, arguments: [first, second] } = call;
    if (ts.isPropertyAccessExpression(expression)) {
      const method = expression.name.text;
      if (first && ts.isStringLiteralLike(first) && ["get", "getAll", "has"].includes(method)
        && checker.getTypeAtLocation(expression.expression).getSymbol()?.name === "URLSearchParams") {
        manual.set(first.text, method === "getAll" ? "string[]" : "string");
      }
      return;
    }
    if (!ts.isIdentifier(expression)) return;
    const target = declaration(checker, checker.getSymbolAtLocation(expression));
    const name = target && ts.isFunctionDeclaration(target) ? target.name?.text : expression.text;
    if (name === "withApiRoute" && second) {
      const options = checker.getTypeAtLocation(second);
      capture("body", propertyType(checker, second, options, "bodySchema"), second);
      capture("query", propertyType(checker, second, options, "querySchema"), second);
    } else if (name === "parseSearchParams" && second) {
      capture("query", checker.getTypeAtLocation(second), second);
    } else if (request && first && ts.isIdentifier(first) && target && ts.isFunctionDeclaration(target)
      && checker.getSymbolAtLocation(first)?.valueDeclaration === request && target.body) {
      // A handler can delegate parsing, e.g. the ticket history cursor and health overview.
      visitHandler(target);
    }
  }

  function visitHandler(fn: ts.Declaration) {
    if (visited.has(fn)) return;
    visited.add(fn);
    const entry = ts.isVariableDeclaration(fn) && fn.initializer ? fn.initializer : fn;
    const request = ts.isFunctionLike(entry) ? entry.parameters[0] : undefined;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) inspect(node, request);
      ts.forEachChild(node, visit);
    }
    visit(entry);
  }

  visitHandler(handler);
  const extra = [...manual].filter(([name]) => !typedKeys.has(name)).map(([name, type]) => `${fieldName(name)}?: ${type}`).sort();
  if (extra.length) queries.add(`{ ${extra.join("; ")} }`);
  return {
    ...(bodies.size && { body: alternatives(bodies) }),
    ...(queries.size && { query: alternatives(queries) }),
  };
}

/** One type graph for all reviewed routes. Read the schema's input type without importing or running a handler. */
export function operationInputHints(root: string, operations: readonly Operation[]): Record<string, InputHint> {
  const routeFile = (path: string) => resolve(root, "src/app" + path, "route.ts");
  const files = [...new Set(operations.map(op => routeFile(op.path)))].sort();
  if (!files.length) return {};
  const config = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const { options } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root);
  const program = ts.createProgram(files, { ...options, noEmit: true, incremental: false, types: [] });
  const checker = program.getTypeChecker();
  const hints = new Map<string, InputHint>();
  for (const { method, path } of operations) {
    const source = program.getSourceFile(routeFile(path));
    const route = source && checker.getSymbolAtLocation(source);
    const handler = route && declaration(checker, checker.getExportsOfModule(route).find(item => item.name === method));
    if (!handler) continue;
    const hint = handlerInputs(checker, handler);
    if (hint.body || hint.query) hints.set(method + " " + path, hint);
  }
  return Object.fromEntries([...hints.keys()].sort().map(key => [key, hints.get(key)!]));
}
