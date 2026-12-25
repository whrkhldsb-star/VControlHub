// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("a schema with capital letters in its name", () => {
  it("is looked up in pg_namespace by the media upload migration, whose earlier forms stay accepted", () => {
    const sql = readText("prisma/migrations/20260618100000_add_media_upload_sessions_55c/migration.sql");
    expect(sql).not.toContain("\r\n");
    expect(sql).not.toContain("::regnamespace");
    expect(sql).toContain("(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = current_schema())");

    const checker = readText("deploy/check-upgrade-migrations.mjs");
    expect(checker).toContain("726dbc797500287aec89fc333aa12d2a3a8b49eaf655643a9d499df4269e4a17");
    expect(checker).toContain("187cfea12743a506c609c65acef7d2d35b2d1a1358ab20168bbb58f66075e28b");
  });
});
