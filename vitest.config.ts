import { defineConfig } from "vitest/config";
import { parseCLI } from "vitest/node";
import react from "@vitejs/plugin-react";
import path from "node:path";

// Vitest 5 does not forward --exclude or --environment to inline projects.
// In particular, the two unit shards exclude database integration suites.
const { options: cli } = parseCLI(["vitest", ...process.argv.slice(2)], { allowUnknownOptions: true });
// Server suites need Node's native fetch, streams and timers. Avoid booting a
// DOM per file. Mixed suites that render components opt in with a jsdom pragma.
const serverTests = [
  "src/app/api/**/*.test.ts",
  "src/lib/!(a11y|hooks|http|preferences|ui|ws)/**/*.test.ts",
  "{deploy,prisma,scripts}/**/*.test.ts",
];

export default defineConfig({
  plugins: [react()],
  test: {
    environment: cli.environment ?? "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    // Main-process setup: keeps the bcrypt addon loaded for the whole run.
    globalSetup: ["./src/test/global-setup.ts"],
    globals: true,
    // A test that passes only on its second try does not stop a change, but it is named: it has met a race.
    retry: process.env.CI ? 1 : 0,
    reporters: process.env.GITHUB_ACTIONS ? ["default", "github-actions", "./src/test/second-try-reporter.ts"] : ["default"],
    // Exclude Playwright e2e specs — they run via `npx playwright test`, not vitest.
    // Glob `node_modules**`/`dist**` (not bare names) so upgrade/rollback copies
    // (node_modules.previous-*, dist.failed-*, …) are never picked up as tests.
    exclude: ["**/node_modules*/**", "**/dist*/**", "**/.next*/**", "e2e/**", "playwright.config.*", ...(cli.exclude ?? [])],
    projects: [
      { extends: true, test: { name: "server", environment: cli.environment ?? "node", include: serverTests } },
      { extends: true, test: { name: "suite", exclude: serverTests } },
    ],
    pool: "threads",
    // One per core of a GitHub runner. Files share nothing: each that uses PostgreSQL has a database of its own
    // (src/test/own-database.ts).
    maxWorkers: 4,
    isolate: true,
    // How slow the machine is says nothing about the code. A busy runner needs seconds for what takes a tenth here, so
    // a limit only ends what is stuck (src/test/setup.ts does the same for the conditions a test waits for).
    testTimeout: 60_000,
    hookTimeout: 60_000,
    expect: { poll: { timeout: 15_000 } },
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "lcov"],
      reportsDirectory: "coverage",
      // Layered floors:
      // - Global: monorepo floor after R28 splits + large SSH/WebDAV surfaces.
      // - src/lib/**: higher bar for business logic (enforced when coverage
      //   is collected for those files).
      // Route shells (page/layout/loading) are excluded from the denominator.
      thresholds: {
        lines: 70,
        statements: 68,
        functions: 68,
        branches: 55,
        // Domain logic floor — monorepo lib currently ~69% statements overall
        // (SSH/WebDAV/sync packages pull it down). Keep a soft bar below the
        // measured aggregate so pure-helper regressions still fail CI.
        "src/lib/**/*.{ts,tsx}": {
          lines: 68,
          statements: 68,
          functions: 65,
          branches: 50,
        },
      },
      exclude: [
        "**/node_modules/**",
        "**/.next/**",
        "**/dist/**",
        "**/coverage/**",
        "**/*.config.{ts,js,mjs,cjs}",
        "**/prisma/**",
        "**/scripts/**",
        "**/public/**",
        "**/__tests__/**",
        "**/*.test.{ts,tsx}",
        "**/*.spec.{ts,tsx}",
        "src/test/**",
        "src/types/**",
        "src/lib/i18n/dictionaries/**",
        // Pure re-export barrels (R28 god-file splits) — no executable code.
        "src/lib/storage/service.ts",
        "src/lib/sync/service.ts",
        "src/lib/health/service.ts",
        "src/lib/backup/service.ts",
        "src/lib/ai/service.ts",
        "src/lib/quick-service/service.ts",
        // Next.js App Router shells — mostly composition / static markup.
        "src/app/**/page.tsx",
        "src/app/**/layout.tsx",
        "src/app/**/loading.tsx",
        "src/app/**/error.tsx",
        "src/app/**/not-found.tsx",
        "src/app/**/template.tsx",
      ],
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
