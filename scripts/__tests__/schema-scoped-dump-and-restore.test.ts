// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pgDumpSchemaArgs } from "../lib/backup-common.mjs";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("schema scoped dump and restore", () => {
  it("P1-1: pgDumpSchemaArgs always passes --schema (including public) so database-wide objects are never dumped", () => {
    expect(pgDumpSchemaArgs("public")).toEqual(["--schema", '"public"']);
    expect(pgDumpSchemaArgs("hub_private")).toEqual(["--schema", '"hub_private"']);
    expect(pgDumpSchemaArgs()).toEqual(["--schema", '"public"']);
  });

  it("P1-2: restore.mjs resets target schema without CASCADE and checks cross-schema dependents", () => {
    const restore = readText("scripts/restore.mjs");
    expect(restore).toContain("pg_depend");
    expect(restore).not.toMatch(/DROP\s+(?:TABLE|TYPE)\b[^\n;]*\bCASCADE/i);
    expect(restore).toContain("RESTRICT");
  });

  it("P1-5 & P1-6: backup.mjs tolerates unreferenced missing LOCAL roots, deduplicates FILE_VERSION_DIR, and validates archive before publish", () => {
    const backup = readText("scripts/backup.mjs");
    expect(backup).toContain("'hasRefs'");
    expect(backup).toContain("alreadyCoveredByExternal");
    expect(backup).toContain("await inspectArchive(outputPath)");
  });

  it("P1-8, P2-2, P2-11: restore.mjs supports Compose env-only DATABASE_URL and Windows unified maintenance locks + canonical env", () => {
    const restore = readText("scripts/restore.mjs");
    expect(restore).toContain("stableInstallRoot");
    expect(restore).toContain(".windows-deploy.lock");
    expect(readText("scripts/lib/restore-environment.mjs")).toContain("!process.env.ENV_FILE?.trim() && resolveComposeDatabaseUrl(process.env)");

    const winPub = readText("deploy/windows/publish-release.ps1");
    expect(winPub).toContain(".restore.lock");
    expect(winPub).toContain('-ConfigFile "');
  });
});
