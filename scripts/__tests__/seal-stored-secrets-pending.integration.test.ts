// @vitest-environment node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { encrypt } from "@/lib/crypto/service";
import { prisma } from "@/lib/db";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";

import { SEAL_PENDING_EXIT_CODE } from "../release-migrate.mjs";

const TABLES = ["servers", "SshKey", "User", "ai_providers", "cloud_billing_accounts", "itsm_connections", "settings"] as const;

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("the sealing step's check before the release snapshot", () => {
  const prefix = `sealing-check-${randomUUID().slice(0, 8)}-`;
  const views = `sealing_check_${randomUUID().replaceAll("-", "")}`;
  let admin: Client;

  beforeAll(async () => {
    assertDisposableTestDatabase();
    // The step sees only this suite's rows: each table is a view of them in a schema of its own.
    const schema = parseDatabaseSchema(process.env.DATABASE_URL!);
    admin = new Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${views}`);
    for (const table of TABLES) {
      const id = table === "settings" ? "key" : "id";
      await admin.query(`CREATE VIEW ${views}."${table}" AS SELECT * FROM "${schema}"."${table}" WHERE "${id}" LIKE '${prefix}%'`);
    }
  });
  afterAll(async () => {
    await prisma.setting.deleteMany({ where: { key: { startsWith: prefix } } });
    await admin.query(`DROP SCHEMA ${views} CASCADE`);
    await admin.end();
    await prisma.$disconnect();
  });

  /** scripts/seal-stored-secrets.ts as release-migrate.mjs runs it from a source tree, against this suite's rows. */
  function check(...args: string[]) {
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set("schema", views);
    return spawnSync(process.execPath, ["--import", "tsx", path.join("scripts", "seal-stored-secrets.ts"), ...args], {
      encoding: "utf8", timeout: 120_000, env: { ...process.env, DATABASE_URL: url.toString(), ENCRYPTION_KEY: "w5f-sealing-check-key" },
    });
  }

  it("exits with the code release-migrate reads while a stored secret waits to be sealed, and writes nothing", async () => {
    const key = `${prefix}smtp.pass`;
    await prisma.setting.create({ data: { key, value: "plain-setting" } });
    const pending = check("--pending");
    expect(pending.status, pending.stderr).toBe(SEAL_PENDING_EXIT_CODE);
    expect(pending.stdout).toContain("[seal-stored-secrets] 1 stored secret(s) wait to be sealed");
    expect(pending.stdout).not.toContain("plain-setting");
    expect((await prisma.setting.findUniqueOrThrow({ where: { key } })).value).toBe("plain-setting");

    await prisma.setting.update({ where: { key }, data: { value: encrypt("sealed-setting") } });
    const sealed = check("--pending");
    expect(sealed.status, sealed.stderr).toBe(0);
    expect(sealed.stdout).toContain("[seal-stored-secrets] every stored secret is already sealed");
  }, 240_000);

  it("refuses an argument it does not know before connecting", () => {
    const refused = check("--seal-everything");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("[seal-stored-secrets] unknown arguments: --seal-everything");
  }, 120_000);
});
