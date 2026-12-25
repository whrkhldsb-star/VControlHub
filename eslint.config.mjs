import { defineConfig, globalIgnores } from "eslint/config";
import { READ, ReferenceTracker } from "@eslint-community/eslint-utils";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import reactHooks from "eslint-plugin-react-hooks";

// Match the production scope of arch:check. Integration tests can import app routes.
const nonProduction = ["src/test/**", "**/__tests__/**", "**/*.{test,spec}.*", "**/*.d.ts"];
const extensions = "{js,jsx,mjs,cjs,ts,tsx,mts,cts}";

// A named-import restriction alone misses `import os from "node:os"; os.tmpdir()`.
// Track the imported binding so aliases are covered and os.hostname() stays legal.
const osPaths = { tmpdir: { [READ]: true }, homedir: { [READ]: true }, userInfo: { [READ]: true } };
const osModules = { os: osPaths, "node:os": osPaths };
const noStaticOsPaths = {
  meta: { type: "problem", schema: [] },
  create(context) {
    return {
      Program(program) {
        const tracker = new ReferenceTracker(context.sourceCode.getScope(program), { mode: "legacy" });
        for (const { node } of [...tracker.iterateEsmReferences(osModules), ...tracker.iterateCjsReferences(osModules)]) {
          context.report({
            node,
            message: "Use @/lib/runtime/platform-paths for host paths. Next's file tracer can scan the build user's entire profile.",
          });
        }
      },
    };
  },
};

/** Folders of src/ that another layer may not import, through the alias or with dots (AGENTS.md §1). */
const closed = (folders, message) => ({ regex: `^(?:@/|(?:\\.{1,2}/)+(?:src/)?)(?:${folders})(?:/|$)`, message });
const INTERNALS = {
  regex: "^@/lib/[^/]+/(?:.*-internals|internal/.*)$",
  message: "This file is private to its domain: import from a public one, or move what both need out of it (AGENTS.md §1).",
};
const DATABASE = [
  closed("lib/db", "Pages and routes reach the database through a function of src/lib/<domain> (AGENTS.md §1)."),
  { regex: "^@prisma/client(?:/|$)", message: "Pages and routes use the types a domain exports, not the database client's (AGENTS.md §1)." },
];
const PAGES = closed("app", "src/components cannot import src/app: move what both need into src/lib, or pass a callback from the page (AGENTS.md §1).");
const UI = closed("app|components", "src/lib cannot import the UI: move what both need into src/lib (AGENTS.md §1).");
const AUDIT_SCOPE = {
  regex: "(?:^|/)team-scope(?:\\.[cm]?[jt]s)?$",
  importNames: ["teamWhere", "rawTeamScope"],
  message: "Import activeCustomerTeamWhere or rawActiveCustomerScope by name. Only audit history includes archived customers (AGENTS.md §2).",
};
const restrictedImports = (imports, importNames = AUDIT_SCOPE.importNames) => ["error", {
  patterns: [INTERNALS, ...imports, { ...AUDIT_SCOPE, importNames }],
}];

/** Helpers that exist once. Others by these names are copies; the shared one says so where it stands. */
const SHARED_HELPERS = "/^(isRecord|isLeaseLostError|getWorkerState|formatBytes|formatTime|formatSize|formatFileSize|readCookie|extractCookie|hasActive\\w*Job)$/";
const FUNCTION = "/^(ArrowFunctionExpression|FunctionExpression)$/";
const EQUALS = "[operator=/^[!=]==?$/]";
/** A part of an expression that reads the field: `a.field`, `a?.field`, `(a as B).field`, `a.field!`. */
const field = (part, name) => `[${part}.property.name=${name}], [${part}.expression.property.name=${name}]`;
const message = (part) => `:matches(${field(part, "'message'")}, [${part}.callee.name='String'][${part}.arguments.0.property.name='message'])`;
const CLIENT_METHODS = "/^(find(Many|First|Unique)(OrThrow)?|count|aggregate|groupBy|create(Many)?|update(Many)?|upsert|delete(Many)?|\\$(transaction|queryRaw|executeRaw))$/";
const driver = (part) => `:matches([${part}.name=/driver$/i], ${field(part, "/driver$/i")})`;
const driverName = (part) => `:matches([${part}.value=/^[A-Z][A-Z0-9_]*$/], [${part}.object.name=/Driver$/])`;

/** Patterns that production code does not use, with what it uses instead. */
const PATTERNS = {
  helperCopy: {
    selector: [
      `FunctionDeclaration[id.name=${SHARED_HELPERS}]`,
      `VariableDeclarator[id.name=${SHARED_HELPERS}][init.type=${FUNCTION}]`,
      `VariableDeclarator[id.name=${SHARED_HELPERS}][init.type='CallExpression'][init.arguments.0.type=${FUNCTION}]`,
      `:matches(Property, PropertyDefinition, MethodDefinition):matches([key.name=${SHARED_HELPERS}], [key.value=${SHARED_HELPERS}])[value.type=${FUNCTION}]`,
    ].join(", "),
    message: "Use the shared helper from AGENTS.md §2 instead of a copy.",
  },
  errorWithCode: {
    // A TypeScript assertion can wrap the first argument in an expression node.
    selector: "CallExpression[callee.object.name='Object'][callee.property.name='assign'][callee.computed=false][arguments.length>1]"
      + ":matches([arguments.0.type='NewExpression'][arguments.0.callee.name='Error'], "
      + "[arguments.0.expression.type='NewExpression'][arguments.0.expression.callee.name='Error'])",
    message: "Throw a typed AppError with a stable code (AGENTS.md §2).",
  },
  errorByName: {
    selector: `BinaryExpression${EQUALS}:matches(${field("left", "'name'")})[right.value=/Error$/], BinaryExpression${EQUALS}:matches(${field("right", "'name'")})[left.value=/Error$/]`,
    message: "Recognise an error by its class or code, not by its name (AGENTS.md §2).",
  },
  errorByMessage: {
    selector: [
      `BinaryExpression${EQUALS}${message("left")}[right.value=/./]`, `BinaryExpression${EQUALS}${message("right")}[left.value=/./]`,
      `CallExpression[callee.property.name=/^(includes|startsWith|endsWith|match|matchAll|search|indexOf|lastIndexOf)$/]${message("callee.object")}`,
      `CallExpression[callee.property.name=/^(test|exec)$/]${message("arguments.0")}`,
    ].join(", "),
    message: "Recognise an error by its class or code, not by its text (AGENTS.md §2).",
  },
  serverAction: {
    selector: "ExpressionStatement[directive='use server']",
    message: "A change goes through a route handler, called with api.* (AGENTS.md §2).",
  },
  driverByName: {
    selector: [
      `BinaryExpression${EQUALS}${driver("left")}${driverName("right")}`, `BinaryExpression${EQUALS}${driver("right")}${driverName("left")}`,
      `SwitchStatement${driver("discriminant")} > SwitchCase${driverName("test")}`,
      `CallExpression[callee.property.name='includes']:matches([callee.object.type='ArrayExpression'], [callee.object.expression.type='ArrayExpression'])${driver("arguments.0")}`,
    ].join(", "),
    message: "Ask the storage driver for a capability; only src/lib/storage/drivers compares names (AGENTS.md §2).",
  },
  clientProbe: {
    // `typeof prisma.job?.findMany === "function"` and `prisma.job?.findMany`.
    selector: [
      `BinaryExpression[left.operator='typeof'][right.value='function']:matches(${field("left.argument", CLIENT_METHODS)})`,
      "MemberExpression[optional=true][object.type='MemberExpression'][object.object.name=/^(prisma|tx)$/]",
    ].join(", "),
    message: "The database client always has it. Give the test's stand-in the method: a guard that is skipped for a stand-in is never tested.",
  },
  cookieName: {
    selector: "TemplateLiteral[quasis.0.value.raw=/^__Host-/]",
    message: "A sign-in cookie has two names: read it with readPrefixedCookie (@/lib/auth/cookie-prefix), write it with @/lib/auth/login-cookies.",
  },
  iconButton: {
    // No text, nothing computed among its children, and no name on it or inside. Form fields: npm run a11y:audit.
    selector: "JSXElement[openingElement.name.name=/^(button|ActionButton)$/]:not(:has(JSXText[value=/\\S/]))"
      + ":not(:has(:matches(JSXElement, JSXFragment) > JSXExpressionContainer)):not(:has(JSXSpreadAttribute))"
      + ":not(:has(JSXAttribute[name.name=/^(aria-label|aria-labelledby|title)$/]))",
    message: "A button that shows only an icon needs an aria-label: a screen reader has nothing to say for it.",
  },
  exportStar: { selector: "ExportAllDeclaration", message: "Name what a module of src/lib makes public (AGENTS.md §1)." },
  rawJson: {
    selector: "CallExpression[callee.property.name='json'][callee.object.name=/^(NextResponse|Response)$/]",
    message: "Answer with jsonResponse(dto) from @/lib/http/json-response, which checks what is sent.",
  },
};
const { exportStar, rawJson, driverByName, ...everywhere } = PATTERNS;

/** Flat config replaces a rule's options, so each folder gets its complete list. A dynamic import counts like any other. */
const production = (files, { imports = [], patterns = [driverByName], except = [] } = {}) => ({
  files: files.map((folder) => `${folder}/**/*.${extensions}`),
  ignores: [...nonProduction, ...except],
  rules: {
    "no-restricted-imports": restrictedImports(imports),
    "no-restricted-syntax": ["error", ...Object.values(everywhere), ...patterns,
      ...[INTERNALS, ...imports, AUDIT_SCOPE].map(({ regex, message }) => ({ selector: `ImportExpression[source.value=/${regex.replaceAll("/", "\\u002F")}/]`, message }))],
  },
});

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: [`src/**/*.${extensions}`],
    ignores: [
      ...nonProduction,
      "src/lib/runtime/platform-paths.ts",
      "src/server.ts",
      "src/worker.ts",
      "src/ssh-ws-proxy.ts",
      "src/ssh-ws-proxy/**",
    ],
    // The tracker needs a global binding for CommonJS require calls, including in .cjs files.
    languageOptions: { globals: { require: "readonly" } },
    plugins: { project: { rules: { "no-static-os-paths": noStaticOsPaths } } },
    rules: { "project/no-static-os-paths": "error" },
  },
  production(["src"]),
  production(["src/lib"], { imports: [UI], patterns: [driverByName, exportStar] }),
  production(["src/lib/storage/drivers"], { imports: [UI], patterns: [exportStar] }),
  production(["src/app"], { imports: DATABASE }),
  // Signing in and out sets cookies on its answer.
  production(["src/app/api"], { imports: DATABASE, patterns: [driverByName, rawJson], except: ["src/app/api/auth/**", "src/app/api/login/**"] }),
  production(["src/components"], { imports: [...DATABASE, PAGES] }),
  // The audit log and its evidence chain retain ownership history after a customer is archived.
  ...[
    ["src/lib/audit/service.ts", "rawTeamScope"],
    ["src/lib/composition/audit-chain.ts", "teamWhere"],
  ].map(([file, allowed]) => ({
    files: [file],
    rules: { "no-restricted-imports": restrictedImports([UI], AUDIT_SCOPE.importNames.filter(name => name !== allowed)) },
  })),
  {
    // A promise nobody waits for goes on after the answer, and one in a condition is always true. Say `void` where the
    // first is meant, and handle its failure there. These rules read the types: they take as long as all others together.
    files: ["src/lib/**/*.ts", "src/app/api/**/*.ts", "src/{server,worker,ssh-ws-proxy,instrumentation}.ts", "src/ssh-ws-proxy/**/*.ts"],
    ignores: nonProduction,
    languageOptions: { parserOptions: { project: "./tsconfig.json", tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: false }],
    },
  },
  {
    files: ["e2e/**/*.ts"],
    ignores: ["e2e/helpers/test.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: [{
        name: "@playwright/test",
        importNames: ["test"],
        message: "Import test from e2e/helpers/test.ts: its pages count as open only once they react.",
      }] }],
    },
  },
  {
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": ["warn", {
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        caughtErrorsIgnorePattern: "^_",
      }],
    },
  },
  {
    files: ["**/__tests__/**/*.{ts,tsx}", "**/*.test.{ts,tsx}", "src/test/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    files: ["scripts/**/*.cjs", "prisma/migrations/**/*.js"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    // No compiler reads these: a name nobody defined would show on the day the script is needed, a restore for one.
    // Next's configuration knows the browser's names everywhere; these of them are forgotten variables here.
    files: ["{scripts,deploy}/**/*.mjs", "*.mjs"],
    languageOptions: { globals: Object.fromEntries(["close", "event", "find", "history", "length", "location", "name", "open", "origin", "parent", "print", "self", "status", "stop", "top"].map((name) => [name, "off"])) },
    rules: { "no-undef": "error" },
  },
  globalIgnores([
    "node_modules.*/**",
    ".next.*/**",
    "dist.*/**",
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "dist/**",
    "coverage/**",
    // Playwright traces contain compiled application and third-party scripts.
    ".playwright-output/**",
    "playwright-report/**",
    "test-results/**",
    "next-env.d.ts",
    "_test_*.js",
    // Scratch/diagnostic scripts (gitignored, never shipped) — one-off CI/API
    // probes written in plain CJS; not part of the linted source tree.
    "tmp/**",
  ]),
]);

export default eslintConfig;
