import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoFile = (relative: string) => readFileSync(path.resolve(__dirname, "../..", relative), "utf8");

describe("FR2-P2-4: pre-migration snapshot switches", () => {
  it("passes both switches into the app container next to RUN_MIGRATIONS_ON_START", () => {
    const compose = repoFile("docker-compose.yml").replace(/\r\n/g, "\n");
    const environment = compose.slice(compose.indexOf("RUN_MIGRATIONS_ON_START:"), compose.indexOf("SEED_ON_START:"));
    expect(environment).toContain("      SKIP_PRE_MIGRATE_BACKUP: ${SKIP_PRE_MIGRATE_BACKUP:-false}\n");
    expect(environment).toContain("      PRE_MIGRATE_BACKUP_KEEP: ${PRE_MIGRATE_BACKUP_KEEP:-5}\n");
  });

  it("leaves the snapshot's pruning to the release migration", () => {
    const orchestrator = repoFile("scripts/release-migrate.mjs");
    expect(orchestrator).toContain("snapshotsToPrune(readdirSync(dir), env.PRE_MIGRATE_BACKUP_KEEP, path.basename(file))");
    expect(orchestrator).toContain('Math.max(1, /^\\d+$/.test(keepSetting ?? "") ? Number(keepSetting) : 5)');
  });

  it("documents both switches where RUN_MIGRATIONS_ON_START is documented", () => {
    for (const file of ["deploy/README.md", "docs/ci-gates.md"]) {
      const text = repoFile(file);
      expect(text).toContain("RUN_MIGRATIONS_ON_START");
      expect(text).toContain("SKIP_PRE_MIGRATE_BACKUP");
      expect(text).toContain("PRE_MIGRATE_BACKUP_KEEP");
    }
  });
});
