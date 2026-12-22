import { defineConfig, globalIgnores } from "eslint/config";
import { READ, ReferenceTracker } from "@eslint-community/eslint-utils";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import reactHooks from "eslint-plugin-react-hooks";
import { CANONICAL_HELPERS, TRACKED_HELPERS } from "./scripts/arch/helpers.mjs";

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

const persistenceImport = {
  regex: "^(?:@/lib/db|@prisma/client)(?:/|$)",
  message: "src/app and src/components must use domain functions and DTOs for database access (AGENTS.md §1).",
};
const exportStar = {
  selector: "ExportAllDeclaration",
  message: "Name the public exports explicitly in src/lib (AGENTS.md §1).",
};
const assignError = {
  // A TypeScript assertion can wrap the first argument in an expression node.
  selector: "CallExpression[callee.object.name='Object'][callee.property.name='assign'][callee.computed=false][arguments.length>1]"
    + ":matches([arguments.0.type='NewExpression'][arguments.0.callee.name='Error'], "
    + "[arguments.0.expression.type='NewExpression'][arguments.0.expression.callee.name='Error'])",
  message: "Use a typed AppError with a stable code (AGENTS.md §2).",
};

// Flat config replaces a rule's options. Keep every applicable selector together, including in canonical files.
function syntaxRules({ allowedHelper, inLib = false } = {}) {
  const names = Object.values(TRACKED_HELPERS).flat().filter((name) => name !== allowedHelper);
  const helper = `/^(${names.join("|")})$/`;
  const fn = "/^(ArrowFunctionExpression|FunctionExpression)$/";
  return {
    "no-restricted-syntax": ["error", {
      selector: [
        `FunctionDeclaration[id.name=${helper}]`,
        `VariableDeclarator[id.name=${helper}][init.type=${fn}]`,
        `VariableDeclarator[id.name=${helper}][init.type='CallExpression'][init.arguments.0.type=${fn}]`,
        `:matches(Property, PropertyDefinition, MethodDefinition):matches([key.name=${helper}], [key.value=${helper}])[value.type=${fn}]`,
      ].join(", "),
      message: "Use the shared helper from AGENTS.md §2 instead of defining a local copy.",
    }, assignError, ...(inLib ? [exportStar] : [])],
  };
}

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
  {
    files: [`src/**/*.${extensions}`],
    ignores: nonProduction,
    rules: syntaxRules(),
  },
  {
    files: [`src/lib/**/*.${extensions}`],
    ignores: nonProduction,
    rules: {
      ...syntaxRules({ inLib: true }),
      "no-restricted-imports": ["error", { patterns: [{
        regex: "^@/(?:app|components)(?:/|$)",
        message: "src/lib cannot import the UI. Move shared code into src/lib (AGENTS.md §1).",
      }] }],
    },
  },
  ...Object.entries(CANONICAL_HELPERS).map(([name, path]) => ({
    files: [path],
    rules: syntaxRules({ allowedHelper: name, inLib: path.startsWith("src/lib/") }),
  })),
  {
    files: [`src/app/**/*.${extensions}`],
    ignores: nonProduction,
    rules: {
      "no-restricted-imports": ["error", { patterns: [persistenceImport] }],
    },
  },
  {
    files: [`src/components/**/*.${extensions}`],
    ignores: nonProduction,
    rules: {
      "no-restricted-imports": ["error", { patterns: [persistenceImport, {
        regex: "^(?:@/|(?:\\./)*\\.\\./(?:\\.{1,2}/)*(?:src/)?)app(?:/|$)",
        message: "src/components cannot import src/app. Move shared code into src/lib or pass a callback from the page (AGENTS.md §1).",
      }] }],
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
  // Client-only initialization, including theme and locale from localStorage.
  {
    files: [
      "src/lib/i18n/use-locale.ts",
      "src/lib/theme/use-theme.ts",
      "src/components/global-search.tsx",
      "src/components/notification-bell.tsx",
      // Host-key TOFU: controlled fingerprint field is seeded from server-action
      // state when the probe returns (defaultValue cannot update after first render).
      "src/app/servers/server-card-edit-form.tsx",
      "src/app/servers/server-create-form.tsx",
      // Client-only portal mount flag (document/body available after hydration).
      "src/app/servers/server-overview-card.tsx",
      // External/async synchronization where state reset is the observable UI update.
      "src/app/ai/hooks/use-ai-chat-stream.ts",
      "src/app/downloads/downloads-client.tsx",
      "src/app/image-bed/use-image-bed-actions.ts",
      "src/app/media/media-item-card.tsx",
      "src/app/servers/batch-server-action-panel.tsx",
      "src/app/settings/system-config-section.tsx",
      "src/app/tickets/*/ticket-detail-client.tsx",
      "src/app/users/users-client.tsx",
    ],
    rules: { "react-hooks/set-state-in-effect": "off" },
  },
  // Suppress for useEffect that intentionally initializes state from localStorage on mount
  {
    files: [
      "src/app/ai/ai-client.tsx",
      "src/app/docker/page.tsx",
      "src/app/image-bed/page.tsx",
      "src/app/monitoring/page.tsx",
      "src/app/preferences/page.tsx",
      "src/app/quick-services/quick-services-client.tsx",
    ],
    rules: { "react-hooks/set-state-in-effect": "off" },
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
    // k6 load scripts are not Next/React modules; run under k6 runtime only.
    "scripts/load/**",
    // Scratch/diagnostic scripts (gitignored, never shipped) — one-off CI/API
    // probes written in plain CJS; not part of the linted source tree.
    "tmp/**",
  ]),
]);

export default eslintConfig;
