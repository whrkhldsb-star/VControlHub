/**
 * Per-file facts for the architecture ratchet (`npm run arch:check`).
 *
 * Every function here is a pure function of (path, text), so the rules can be
 * unit tested without a repository. The facts are syntactic on purpose: each
 * one is a pattern AGENTS.md forbids or wants gone, and the ratchet only needs
 * stable counts, not type information.
 */
import ts from "typescript";
import { DOMAIN_PUBLIC_ENTRIES } from "./entries";
import { CANONICAL_HELPERS, TRACKED_HELPERS } from "./helpers.mjs";

const HELPER_GROUP = new Map(
  Object.entries(TRACKED_HELPERS).flatMap(([group, names]) => names.map((name) => [name, group] as const)),
);

const MODEL_NAMES = "astra|fable|opus|gemini|sonnet|haiku|gpt|codex|claude|xhigh|glm|qwen|kimi|deepseek";
const AUDIT_WORDS = "audit(?:ed)? (?:round|pass|fix(?:es)?|findings?)|review(?:ed)?|round|wave|shard|remediation|closeout|findings?";

/**
 * Match finding IDs, review rounds and model names next to an audit word.
 * A bare model name is not enough: the AI
 * domain documents provider behaviour ("Gemini sends no index", "GPT-5 refuses
 * max_tokens") and `.opus` is an audio codec. Standard names such as `SHA-256`,
 * `UTF-8`, `ISO-8601`, `TEST-NET-1`, curve `P-256` and Cloudflare `R2/` do not match.
 */
export const AUDIT_COMMENT_PATTERNS: readonly RegExp[] = [
  /\bTR-\d{3}\b/,
  /\b(?:[A-Z][A-Z0-9]{0,4}-P\d-\d{1,3}|FEAT-P\d)\b/,
  /\bP[0-3]-\d{1,3}\b/,
  /\b[ADS]\d{1,2}-\d{1,3}\b/,
  /\b(?:INV-[A-Z]\d+|OPEN-\d+|FE-\d+|[AD]-\d{2}|P-0\d\d|OPT-\d+)\b/,
  /\bR\d{1,2}[a-z]?\b(?!\s*\/)/,
  /\bT\d{2}[a-z]\b/,
  /\b(?:wave|shard)[ -]?\d+[a-z]?\b/i,
  /\bcloseout\b/i,
  new RegExp(`\\b(?:${MODEL_NAMES})\\b[^\\n]{0,40}?\\b(?:${AUDIT_WORDS})\\b`, "i"),
  new RegExp(`\\b(?:${AUDIT_WORDS})\\b[^\\n]{0,40}?\\b(?:${MODEL_NAMES})\\b`, "i"),
];

export type ImportKind = "static" | "dynamic" | "typeOnly";

export type CommentFacts = {
  auditCommentLines: string[];
  compatDates: string[];
};

export const OVERSIZED_FUNCTION_LOC = 200;

export type FileFacts = CommentFacts & {
  /** Module specifiers: static and dynamic imports, re-exports, `require`, `import("x")` types. */
  imports: string[];
  importsByKind: Record<ImportKind, string[]>;
  exportStars: { from: string; typeOnly: boolean }[];
  reexportsPrisma: boolean;
  undatedReexportShim: boolean;
  oversizedFunctions: { name: string; line: number; loc: number }[];
  /** One entry (the TRACKED_HELPERS group) per non-canonical definition. */
  helperDefinitions: string[];
  hasActiveJobHelpers: number;
  /** Comparisons of a `*driver` value against a driver string or `StorageDriver.X`. */
  driverBranches: number;
  /** References to `csrfFetch` other than imports, exports and its own declaration. */
  csrfFetchUses: number;
  /** `err.message.includes("...")`-style string matching on error messages. */
  errorMessageMatches: number;
  objectAssignCode: number;
  errorNameChecks: number;
  errorMessageExact: number;
  /** A `'use server'` directive at module or function level. */
  usesServerDirective: boolean;
  /** `export ... from` and `import { x }; export { x }` forwards: target module, names, dated compat comment. */
  forwardedExports: { from: string; names: number; dated: boolean }[];
  /** `NextResponse.json(...)` and `Response.json(...)` calls. */
  rawJsonResponses: number;
  effectCallsApiGet: boolean;
};

export function scriptKindFor(path: string): ts.ScriptKind {
  if (/\.[cm]?tsx$/.test(path) || path.endsWith(".jsx")) return path.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
  return /\.[cm]?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const breaks = text.split("\n").length - 1;
  return text.endsWith("\n") ? breaks : breaks + 1;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function terminalName(expression: ts.Expression): string | undefined {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return undefined;
}

const isDriverValue = (expression: ts.Expression): boolean => /driver$/i.test(terminalName(expression) ?? "");

/** `"SFTP"` or `StorageDriver.SFTP`. Storage drivers are upper-case enum values; lower-case strings ("json-file") are not. */
function isDriverConstant(expression: ts.Expression): boolean {
  const node = unwrap(expression);
  if (ts.isStringLiteralLike(node)) return /^[A-Z][A-Z0-9_]*$/.test(node.text);
  return ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && /Driver$/.test(node.expression.text);
}

const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function isMessageValue(expression: ts.Expression): boolean {
  const node = unwrap(expression);
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "message";
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "String") {
    const [argument] = node.arguments;
    return argument !== undefined && isMessageValue(argument);
  }
  return false;
}

/** Like driver comparisons, reversed operands and negated tests express the same dependency. */
function countErrorCheck(facts: FileFacts, expression: ts.Expression, literal: ts.Expression): void {
  const value = unwrap(literal);
  if (!ts.isStringLiteralLike(value)) return;
  const property = unwrap(expression);
  if (ts.isPropertyAccessExpression(property) && property.name.text === "name" && value.text.endsWith("Error")) facts.errorNameChecks++;
  if (isMessageValue(property)) facts.errorMessageExact++;
}

/** Catch both direct re-exports and `import { prisma as db }; export { db }`. */
function reexportsPrisma(source: ts.SourceFile): boolean {
  const bindings = new Set(["prisma"]);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const names = statement.importClause?.namedBindings;
    if (!names || !ts.isNamedImports(names)) continue;
    for (const specifier of names.elements) {
      if (!specifier.isTypeOnly && specifier.propertyName?.text === "prisma") bindings.add(specifier.name.text);
    }
  }
  const isBinding = (expression: ts.Expression) => {
    const value = unwrap(expression);
    return ts.isIdentifier(value) && bindings.has(value.text);
  };
  return source.statements.some((statement) => {
    if (ts.isExportAssignment(statement)) return isBinding(statement.expression);
    if (ts.isVariableStatement(statement) && statement.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)) {
      return statement.declarationList.declarations.some((decl) => decl.initializer && isBinding(decl.initializer));
    }
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) return false;
    return statement.exportClause.elements.some((specifier) => {
      const name = (specifier.propertyName ?? specifier.name).text;
      return !specifier.isTypeOnly && (specifier.name.text === "prisma" || name === "prisma" || (!statement.moduleSpecifier && bindings.has(name)));
    });
  });
}

const STRING_MATCHERS = new Set(["includes", "startsWith", "endsWith", "match", "matchAll", "search", "indexOf", "lastIndexOf"]);

function isFunctionLike(expression: ts.Expression | undefined): boolean {
  if (!expression) return false;
  const node = unwrap(expression);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true;
  // `const formatTime = useCallback((value) => ..., [])` defines the helper too.
  return ts.isCallExpression(node) && isFunctionLike(node.arguments[0]);
}

function hasUseServerDirective(statements: ts.NodeArray<ts.Statement>): boolean {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) return false;
    if (statement.expression.text === "use server") return true;
  }
  return false;
}

/** An identifier that names a binding (import, export, declaration, key) rather than using it. */
function isBindingName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isExportSpecifier(parent)) return true;
  return (
    (ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isParameter(parent)) &&
    parent.name === node
  );
}

function isFunctionWithBody(node: ts.Node): node is ts.FunctionLikeDeclaration & { body: ts.ConciseBody } {
  return ts.isFunctionLike(node) && "body" in node && !!node.body;
}

/** Comment text, found by skipping string, template, regex and JSX-text tokens. */
export function extractComments(text: string, source: ts.SourceFile): string[] {
  const opaque: Array<[number, number]> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) opaque.push([node.pos, node.end]);
    else if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isRegularExpressionLiteral(node)) {
      opaque.push([node.getStart(source), node.end]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  opaque.sort((a, b) => a[0] - b[0]);
  const comments: string[] = [];
  let next = 0;
  let index = 0;
  while (index < text.length) {
    while (next < opaque.length && opaque[next]![1] <= index) next++;
    const range = opaque[next];
    if (range && range[0] <= index) {
      index = range[1];
      continue;
    }
    if (text[index] === "/" && (text[index + 1] === "/" || text[index + 1] === "*")) {
      const block = text[index + 1] === "*";
      const close = block ? text.indexOf("*/", index + 2) : text.indexOf("\n", index);
      const end = close < 0 ? text.length : close + (block ? 2 : 0);
      comments.push(text.slice(index, end));
      index = end;
      continue;
    }
    index++;
  }
  return comments;
}

export function auditCommentLines(comments: readonly string[]): string[] {
  return comments
    .flatMap((comment) => comment.split("\n"))
    .map((line) => line.replace(/^\s*(?:\/\/+|\/\*+|\*+\/?)?\s*/, "").replace(/\s*\*\/\s*$/, "").trim())
    .filter((line) => AUDIT_COMMENT_PATTERNS.some((pattern) => pattern.test(line)));
}

// Quoted arguments, escaped hashes and parameter expansions are shell data.
const SHELL_COMMENT = /'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\.|(?:^|[\s;|&()])#(.*)/g;
// Prisma schema comments (// and /// documentation) start outside string literals.
const PRISMA_COMMENT = /"(?:\\.|[^"\\])*"|\/\/\/?(.*)/g;
// The agent also carries removal dates. Skip Go string, rune and raw literals.
const GO_COMMENT = /`[^`]*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g;

const DATED_COMPAT = /\bcompat\(remove by (\d{4}-\d{2}-\d{2})\)/g;

function compatDates(comments: readonly string[]): string[] {
  return comments.flatMap(comment => Array.from(comment.matchAll(DATED_COMPAT), match => match[1]!));
}

function commentFacts(comments: readonly string[]): CommentFacts {
  return { auditCommentLines: auditCommentLines(comments), compatDates: compatDates(comments) };
}

export function scanToolComments(path: string, text: string): CommentFacts {
  if (path.endsWith(".go")) {
    const comments = Array.from(text.matchAll(GO_COMMENT), match => match[1] ?? "");
    return { auditCommentLines: [], compatDates: compatDates(comments) };
  }
  const lineComment = path.endsWith(".sh") ? SHELL_COMMENT : path.endsWith(".prisma") ? PRISMA_COMMENT : null;
  if (!lineComment) {
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindFor(path));
    return commentFacts(extractComments(text, source));
  }
  const comments: string[] = [];
  for (const line of text.split("\n")) {
    for (const token of line.matchAll(lineComment)) if (token[1]) comments.push(token[1]);
  }
  return commentFacts(comments);
}

const PUBLIC_ENTRY_PATHS = new Set([...DOMAIN_PUBLIC_ENTRIES.values()].flat());

function undatedReexportShim(path: string, source: ts.SourceFile): boolean {
  // Next entry modules and domain public APIs intentionally expose stable paths.
  if (PUBLIC_ENTRY_PATHS.has(path)) return false;
  if (/\/index\.[cm]?[jt]sx?$/.test(path) || /^src\/lib\/.*\/service\.ts$/.test(path)) return false;
  if (/^src\/app\/(?:.*\/)?(?:loading|page|layout|route|error|not-found|template)\.[jt]sx?$/.test(path)) return false;
  const targets = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) return false;
    targets.add(statement.moduleSpecifier.text);
  }
  // Aggregating several modules is a barrel. A shim forwards one module.
  return targets.size === 1;
}

/** Re-exports and re-exported imports, grouped by the module they forward. */
function forwardedExports(source: ts.SourceFile): FileFacts["forwardedExports"] {
  const text = source.text;
  const imported = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.importClause) continue;
    const { name, namedBindings } = statement.importClause;
    const from = statement.moduleSpecifier.text;
    if (name) imported.set(name.text, from);
    if (namedBindings && ts.isNamespaceImport(namedBindings)) imported.set(namedBindings.name.text, from);
    if (namedBindings && ts.isNamedImports(namedBindings)) for (const element of namedBindings.elements) imported.set(element.name.text, from);
  }
  const forwards: FileFacts["forwardedExports"] = [];
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement)) continue;
    const ranges = [...(ts.getLeadingCommentRanges(text, statement.getFullStart()) ?? []), ...(ts.getTrailingCommentRanges(text, statement.end) ?? [])];
    const dated = ranges.some(range => text.slice(range.pos, range.end).search(DATED_COMPAT) !== -1);
    const named = statement.exportClause && ts.isNamedExports(statement.exportClause) ? statement.exportClause.elements : undefined;
    if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      forwards.push({ from: statement.moduleSpecifier.text, names: named?.length ?? 1, dated });
      continue;
    }
    const byModule = new Map<string, number>();
    for (const element of named ?? []) {
      const from = imported.get((element.propertyName ?? element.name).text);
      if (from !== undefined) byModule.set(from, (byModule.get(from) ?? 0) + 1);
    }
    for (const [from, names] of byModule) forwards.push({ from, names, dated });
  }
  return forwards;
}

/** Inline type specifiers erase the entire edge only when there is no value or default binding. */
function declarationKind(node: ts.ImportDeclaration | ts.ExportDeclaration): ImportKind {
  const clause = ts.isImportDeclaration(node) ? node.importClause : node;
  if (!clause) return "static"; // Side-effect import.
  if (clause.isTypeOnly) return "typeOnly";
  if (ts.isImportClause(clause) && clause.name) return "static";
  const bindings = ts.isImportClause(clause) ? clause.namedBindings : clause.exportClause;
  if (!bindings || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) return "static";
  return bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly) ? "typeOnly" : "static";
}

const ITERATION_METHODS = new Set([
  "forEach", "map", "flatMap", "filter", "some", "every", "reduce", "reduceRight",
  "find", "findIndex", "findLast", "findLastIndex", "sort", "toSorted",
]);
const PROMISE_COMBINATORS = new Set(["all", "allSettled", "race", "any"]);

/** Follow calls from effect callbacks. Bind just this AST so shadowed helpers in sibling components stay distinct. */
function effectCallsApiGet(source: ts.SourceFile, effects: ts.Expression[], apiGets: Set<ts.CallExpression>): boolean {
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const checker = ts.createProgram([source.fileName], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: path => path === source.fileName ? source : undefined,
  }).getTypeChecker();
  const visited = new Set<ts.Declaration>();

  function invoke(expression: ts.Expression | undefined): boolean {
    if (!expression) return false;
    const node = unwrap(expression);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return visit(node.body);
    if (ts.isCallExpression(node) && terminalName(node.expression) === "useCallback") return invoke(node.arguments[0]);
    const ref = ts.isPropertyAccessExpression(node) && node.name.text === "current";
    const binding = ref ? node.expression : node;
    if (!ts.isIdentifier(binding)) return false;
    const declaration = checker.getSymbolAtLocation(binding)?.valueDeclaration;
    if (!declaration || visited.has(declaration)) return false;
    visited.add(declaration);
    if (ts.isFunctionDeclaration(declaration) && declaration.body) return visit(declaration.body);
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return false;
    const value = unwrap(declaration.initializer);
    if (!ref) return invoke(value);
    return ts.isCallExpression(value) && terminalName(value.expression) === "useRef" && invoke(value.arguments[0]);
  }

  function visit(node: ts.Node): boolean {
    // A declaration or returned cleanup does not execute when the effect runs.
    if (ts.isFunctionLike(node)) return false;
    if (ts.isCallExpression(node)) {
      if (apiGets.has(node) || invoke(node.expression)) return true;
      const callee = unwrap(node.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        const receiver = ts.isIdentifier(callee.expression) ? callee.expression.text : undefined;
        if (receiver === "Array" && method === "from" && invoke(node.arguments[1])) return true;
        if ((ITERATION_METHODS.has(method) || (receiver === "Promise" && PROMISE_COMBINATORS.has(method)))
          && invoke(node.arguments[0])) return true;
      }
      const name = terminalName(callee);
      if (name && /^(?:setTimeout|setInterval|requestAnimationFrame|queueMicrotask|then|catch|finally)$/.test(name)
        && invoke(node.arguments[0])) return true;
    }
    return ts.forEachChild(node, visit) ?? false;
  }

  return effects.some(invoke);
}

export function scanSourceFile(path: string, text: string): FileFacts {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindFor(path));
  const comments = commentFacts(extractComments(text, source));
  const effects: ts.Expression[] = [];
  const apiGets = new Set<ts.CallExpression>();
  const facts: FileFacts = {
    imports: [],
    importsByKind: { static: [], dynamic: [], typeOnly: [] },
    exportStars: [],
    reexportsPrisma: reexportsPrisma(source),
    ...comments,
    undatedReexportShim: comments.compatDates.length === 0 && undatedReexportShim(path, source),
    oversizedFunctions: [],
    helperDefinitions: [],
    hasActiveJobHelpers: 0,
    driverBranches: 0,
    csrfFetchUses: 0,
    errorMessageMatches: 0,
    objectAssignCode: 0,
    errorNameChecks: 0,
    errorMessageExact: 0,
    usesServerDirective: hasUseServerDirective(source.statements),
    forwardedExports: forwardedExports(source),
    rawJsonResponses: 0,
    effectCallsApiGet: false,
  };
  const addImport = (specifier: string, kind: ImportKind) => {
    facts.imports.push(specifier);
    facts.importsByKind[kind].push(specifier);
  };
  const defineHelper = (name: ts.Node | undefined, isFunction: boolean) => {
    if (!isFunction || !name || !(ts.isIdentifier(name) || ts.isStringLiteral(name))) return;
    const group = HELPER_GROUP.get(name.text);
    if (group && CANONICAL_HELPERS[name.text] !== path) facts.helperDefinitions.push(group);
    if (/^hasActive\w*Job$/.test(name.text)) facts.hasActiveJobHelpers++;
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      addImport(node.moduleSpecifier.text, declarationKind(node));
      if (ts.isExportDeclaration(node) && (!node.exportClause || ts.isNamespaceExport(node.exportClause))) {
        facts.exportStars.push({ from: node.moduleSpecifier.text, typeOnly: node.isTypeOnly });
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      addImport(node.moduleReference.expression.text, node.isTypeOnly ? "typeOnly" : "static");
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      addImport(node.argument.literal.text, "typeOnly");
    } else if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      const isImportCall = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isImportCall || isRequire) && first && ts.isStringLiteralLike(first)) addImport(first.text, isImportCall ? "dynamic" : "static");
      if (first && terminalName(node.expression) === "useEffect") effects.push(first);
      if (ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const target = node.expression.expression;
        const receiver = ts.isIdentifier(target) ? target.text : undefined;
        if (method === "json" && (receiver === "NextResponse" || receiver === "Response")) facts.rawJsonResponses++;
        if (method === "get" && receiver === "api") apiGets.add(node);
        if (method === "assign" && ts.isIdentifier(target) && target.text === "Object" && first && node.arguments.length > 1) {
          const value = unwrap(first);
          if (ts.isNewExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === "Error") facts.objectAssignCode++;
        }
        if (STRING_MATCHERS.has(method) && isMessageValue(target)) facts.errorMessageMatches++;
        if ((method === "test" || method === "exec") && first && isMessageValue(first)) facts.errorMessageMatches++;
        if (method === "includes" && first && isDriverValue(first)) {
          const list = unwrap(target);
          if (ts.isArrayLiteralExpression(list) && list.elements.every((element) => ts.isStringLiteralLike(element))) facts.driverBranches++;
        }
      }
    } else if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
      countErrorCheck(facts, node.left, node.right);
      countErrorCheck(facts, node.right, node.left);
      if ((isDriverValue(node.left) && isDriverConstant(node.right)) || (isDriverValue(node.right) && isDriverConstant(node.left))) {
        facts.driverBranches++;
      }
    } else if (ts.isSwitchStatement(node) && isDriverValue(node.expression)) {
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && isDriverConstant(clause.expression)) facts.driverBranches++;
      }
    } else if (ts.isIdentifier(node) && node.text === "csrfFetch" && !isBindingName(node)) {
      facts.csrfFetchUses++;
    }

    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) defineHelper(node.name, !!node.body);
    else if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) {
      defineHelper(node.name, isFunctionLike(node.initializer));
    }
    if (isFunctionWithBody(node)) {
      if (ts.isBlock(node.body) && hasUseServerDirective(node.body.statements)) facts.usesServerDirective = true;
      const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
      const loc = source.getLineAndCharacterOfPosition(node.end - 1).line - start + 1;
      if (loc > OVERSIZED_FUNCTION_LOC) {
        const name = ts.getNameOfDeclaration(node)?.getText(source) ?? ts.SyntaxKind[node.kind];
        facts.oversizedFunctions.push({ name, line: start + 1, loc });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (effects.length && apiGets.size) facts.effectCallsApiGet = effectCallsApiGet(source, effects, apiGets);
  return facts;
}
