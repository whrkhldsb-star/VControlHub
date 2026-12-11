// @vitest-environment node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetSchemaSql } from "../restore.mjs";

const text = (p: string) => readFile(path.resolve(p), "utf8");
const repair = "prisma/migrations/20261202160000_repair_custom_schema_columns_and_constraints/migration.sql";
afterEach(() => vi.unstubAllEnvs());

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("AW6 disposable PostgreSQL", () => {
  it("S6-P2-2/5/6/7: repairs only the target schema, initializes only its board, and removes dependent views safely", async () => {
    const db = new URL(process.env.DATABASE_URL!);
    if (!/test|audit|_ci/.test(db.pathname) || !["localhost", "127.0.0.1"].includes(db.hostname)) throw new Error("Requires disposable loopback database");
    db.searchParams.delete("schema"); const s = "Aw6_" + randomUUID().replaceAll("-", ""); const role = s.toLowerCase();
    const client = new pg.Client({ connectionString: db.href }); await client.connect();
    try {
      await client.query(`CREATE SCHEMA "${s}"; SET search_path TO "${s}"; CREATE TABLE storage_nodes(id text); CREATE TABLE "StorageNode"(id text);
        CREATE TABLE "User"(id text primary key, "currentTeamId" text); CREATE TABLE teams(id text primary key); CREATE TABLE servers(id text primary key);
        CREATE TABLE team_members("teamId" text,"userId" text); CREATE TABLE quick_services("instanceKey" text,slug text,"serverId" text)`);
      const sql = await text(repair); await client.query(sql); await client.query(sql);
      expect((await client.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema=$1 AND column_name='hostKeySha256'", [s])).rows[0].n).toBe(2);
      expect((await client.query("SELECT count(*)::int AS n FROM pg_constraint WHERE connamespace=(SELECT oid FROM pg_namespace WHERE nspname=current_schema()) AND contype IN ('u','f')")).rows[0].n).toBe(5);
      await client.query('CREATE TABLE public_status_sites (id text,enabled boolean,"updatedAt" timestamp); CREATE TABLE public_status_nodes(published boolean); INSERT INTO public_status_sites VALUES (\'default\',true,now()); INSERT INTO public_status_nodes VALUES (true),(true)');
      db.searchParams.set("schema", s);
      const out = execFileSync(process.execPath, ["scripts/public-status-init.mjs", "--dry-run"], { encoding: "utf8", env: { ...process.env, DATABASE_URL: db.href } });
      expect(JSON.parse(out)).toMatchObject({ action: "none", publishedNodes: 2 });
      await client.query(`CREATE ROLE ${role}; GRANT USAGE, CREATE ON SCHEMA "${s}" TO ${role}; SET ROLE ${role}; CREATE VIEW root_view AS SELECT 1 AS id; CREATE VIEW child_view AS SELECT * FROM root_view`);
      await client.query("SET search_path=pg_catalog"); await client.query(resetSchemaSql(s));
      expect((await client.query("SELECT to_regclass(format('%I.root_view',$1::text)) AS v", [s])).rows[0].v).toBe(null);
    } finally { await client.query(`RESET ROLE; DROP SCHEMA IF EXISTS "${s}" CASCADE; DROP ROLE IF EXISTS ${role}`); await client.end(); }
  });
});
