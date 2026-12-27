// @vitest-environment node
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { sealTwoFactorSecret } from "@/lib/auth/two-factor-secret";
import { sha256File } from "@/lib/crypto/sha256-file";
import { runBinary } from "../lib/backup-common.mjs";
import { rehearseRestore } from "../lib/restore-drill.mjs";

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")(
  "imports a backup, migrates it and removes both successful and failed scratch databases",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "vch-drill-source-"));
    const source = new pg.Client({ connectionString: process.env.DATABASE_URL });
    const role = "drill_role_" + randomBytes(12).toString("hex");
    const login = new URL(process.env.DATABASE_URL!);
    login.username = role;
    login.password = randomBytes(24).toString("hex");
    login.pathname = "/postgres";
    login.search = "";
    const env = {
      // The seed entry point deliberately does nothing when imported by Vitest.
      ...process.env, NODE_ENV: "production" as const, ENV_FILE: join(scratch, ".env"), BACKUP_DIR: scratch,
      ADMIN_INITIAL_PASSWORD: randomBytes(18).toString("hex"),
      ENCRYPTION_KEY: randomBytes(32).toString("hex"), BACKUP_DRILL_DATABASE_URL: login.href,
    };
    const archive = join(scratch, "source.sql.gz");
    await source.connect();
    try {
      await source.query("CREATE ROLE " + role + " LOGIN CREATEDB PASSWORD '" + login.password + "'");
      await runBinary(process.execPath, ["scripts/release-migrate.mjs", "--seed"], { env });
      expect((await source.query('SELECT 1 FROM "User" LIMIT 1')).rowCount).toBe(1);
      vi.stubEnv("ENCRYPTION_KEY", env.ENCRYPTION_KEY);
      await source.query('UPDATE "User" SET "twoFactorEnabled"=true, "twoFactorSecret"=$1', [sealTwoFactorSecret("JBSWY3DPEHPK3PXP")]);
      await runBinary(process.execPath, ["scripts/backup.mjs", archive], { env });
      const options = { type: "DATABASE", archive, appDir: process.cwd(), env, checksum: await sha256File(archive) };
      const counts = await rehearseRestore(options);
      expect(Number(counts.admins)).toBeGreaterThan(0);
      expect(Number(counts.users)).toBeGreaterThan(0);
      const rotated = { ...env, ENCRYPTION_KEY: randomBytes(32).toString("hex"), ENCRYPTION_KEY_PREVIOUS: env.ENCRYPTION_KEY };
      await expect(rehearseRestore({ ...options, env: rotated })).rejects.toThrow(/Isolated restore/);
      await expect(rehearseRestore({ ...options, checksum: "0".repeat(64) })).rejects.toThrow(/Isolated restore/);
      await source.query(`UPDATE "User" SET status='DISABLED'`);
      const disabled = join(scratch, "disabled.sql.gz");
      await runBinary(process.execPath, ["scripts/backup.mjs", disabled], { env });
      await expect(rehearseRestore({ ...options, archive: disabled, checksum: await sha256File(disabled) }))
        .rejects.toThrow(/No usable platform administrator/);
      const owned = await source.query("SELECT datname FROM pg_database WHERE datdba = $1::regrole", [role]);
      expect(owned.rows).toEqual([]);
      expect((await source.query("SELECT count(*) FROM \"User\"")).rows[0].count).toBe(counts.users);
    } finally {
      vi.unstubAllEnvs();
      try { await source.query("DROP ROLE IF EXISTS " + role); }
      finally {
        await source.end();
        await rm(scratch, { recursive: true, force: true });
      }
    }
  }, 180_000,
);
