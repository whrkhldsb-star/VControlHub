import { defineConfig } from "vitest/config";
import { parseCLI } from "vitest/node";
import react from "@vitejs/plugin-react";
import path from "node:path";

// Database suites that assert database-wide totals (every customer's servers, platform backups, global averages,
// whole-table pruning): another file's rows written meanwhile change what they count. Each runs alone, in its own
// group after the parallel ones.
const databaseWideTests = [
  "src/lib/public-status/__tests__/platform.integration.test.ts",
  "src/lib/backup/__tests__/platform-retention-scope.integration.test.ts",
  "src/lib/dashboard/__tests__/analytics-queries.integration.test.ts",
  "src/lib/ai/ops/__tests__/action-receipts.integration.test.ts",
  "src/lib/notification/__tests__/settled-notices.integration.test.ts",
  "src/lib/server-services/__tests__/watch-check.integration.test.ts",
  "src/lib/alert/__tests__/rule-channels.integration.test.ts",
];
const isolateDatabaseWide = process.env.RUN_DATABASE_INTEGRATION_TESTS === "1";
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
    // Exclude Playwright e2e specs — they run via `npx playwright test`, not vitest.
    // Glob `node_modules**`/`dist**` (not bare names) so upgrade/rollback copies
    // (node_modules.previous-*, dist.failed-*, …) are never picked up as tests.
    exclude: ["**/node_modules*/**", "**/dist*/**", "**/.next*/**", "e2e/**", "playwright.config.*", ...(cli.exclude ?? [])],
    // This suite measures platform-wide server and storage totals. Other files create and delete
    // those rows concurrently. Give it a separate run group on a shared integration database.
    projects: [
      { extends: true, test: {
        name: "server", environment: cli.environment ?? "node", include: serverTests,
        exclude: isolateDatabaseWide ? databaseWideTests : [], sequence: { groupOrder: 1 },
      } },
      { extends: true, test: { name: "suite", exclude: serverTests, sequence: { groupOrder: 1 } } },
      ...(isolateDatabaseWide ? databaseWideTests.map((file, index) => ({ extends: true as const, test: {
        name: `database-wide-${index + 1}`, include: [file], sequence: { groupOrder: 2 + index },
      } })) : []),
    ],
    // Pool config (vitest 4 API: poolOptions removed, use top-level).
    // Keep the suite reliable on two-vCPU CI runners. Four V8 coverage workers
    // oversubscribe them and make timer-driven user-event and bcrypt tests
    // cross the 5s test timeout despite passing alone. Developers can still
    // override this through the Vitest CLI on a larger machine.
    pool: "threads",
    maxWorkers: 2,
    isolate: true,
    // Full V8 coverage on the small CI runners can briefly pause jsdom/user-event
    // and bcrypt work. Keep the default long enough to avoid false negatives while
    // still failing genuinely stuck tests promptly.
    testTimeout: 15_000,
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
