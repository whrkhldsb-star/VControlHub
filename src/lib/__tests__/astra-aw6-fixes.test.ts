// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPsqlMetaCommandFilter } from "../../../scripts/lib/backup-common.mjs";
import { acquireComposeLock, OTHER_CLIENTS_SQL, prepareRecoveryEnvironment, resetSchemaSql } from "../../../scripts/restore.mjs";
import { matchesAppliedMigration } from "../../../deploy/check-upgrade-migrations.mjs";
import { buildRemoteBackupCommand } from "../backup/vps-backup-presets";

const text = (p: string) => readFile(path.resolve(p), "utf8");
const repair = "prisma/migrations/20261202160000_repair_custom_schema_columns_and_constraints/migration.sql";
async function filter(s: string) {
  const bytes = Buffer.from(s);
  const chunks = Array.from({ length: Math.ceil(bytes.length / 3) }, (_, i) => bytes.subarray(i * 3, i * 3 + 3));
  return Buffer.concat(await Array.fromAsync(createPsqlMetaCommandFilter({ targetSchema: "Tenant", dropRestrictLines: true })(chunks))).toString();
}
afterEach(() => vi.unstubAllEnvs());

describe("AW6 restore and retention boundaries", () => {
  it("S6-P1-1: validates complete statements, preserving multiline literals, nested comments and COPY data", async () => {
    const data = "not SQL;\t' ; -- text";
    const dump = `-- header\nCREATE /* a /* b */ */ TABLE\n"Tenant".notes (id text DEFAULT 'one;\ntwo'); COPY\n"Tenant".notes (id) FROM stdin;\n${data}\n\\.\n-- PostgreSQL database dump complete\n`;
    const out = await filter(dump);
    expect(out).toContain("'one;\ntwo'"); expect(out).toContain(data); expect(out).toContain("dump complete");
    for (const sql of ['CREATE TABLE\nother.notes(id text);', 'CREATE TABLE "Tenant".notes(id text); DROP TABLE\nother.notes;',
      'ALTER TABLE "Tenant".notes ADD FOREIGN KEY(id) REFERENCES other.t(id);', 'SET search_path TO other;',
      'CREATE TABLE "Tenant".notes(id text); unknown;', 'CREATE FUNCTION "Tenant".new_fn() RETURNS trigger LANGUAGE plpgsql AS $b$BEGIN; END$b$;',
      'COPY "Tenant".notes(id) FROM stdin;\nx\n', 'CREATE TABLE "Tenant".notes (id text)']) await expect(filter(sql)).rejects.toThrow();
  });
  it("S6-P1-2: Compose config binds the lock directory to a named shared volume", async () => {
    const compose = await text("docker-compose.yml");
    const dir = compose.match(/VCH_RESTORE_LOCK_DIR: (\S+)/)?.[1];
    expect(dir).toBeDefined(); expect(compose).toContain(`app_backups:${dir}`);
  });
  it.skipIf(process.platform !== "linux")("S6-P1-2: independent open descriptions contend until release", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aw6-lock-")); vi.stubEnv("VCH_RESTORE_LOCK_DIR", dir);
    try { const release = await acquireComposeLock(); try { await expect(acquireComposeLock()).rejects.toThrow(/lock/); } finally { await release(); }
      await (await acquireComposeLock())(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("S6-P1-3: mismatched or missing archived keys refuse Compose FULL before import without logging keys", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aw6-key-"));
    vi.stubEnv("VCONTROLHUB_DEPLOY_MODE", "compose"); vi.stubEnv("ENCRYPTION_KEY", "runtime-private");
    try {
      await writeFile(path.join(dir, ".env.local"), "ENCRYPTION_KEY=source-private");
      const err = await prepareRecoveryEnvironment(dir, dir, true).then(() => "", (e: Error) => e.message);
      expect(err).toContain("host Compose .env"); expect(err).not.toMatch(/source-private|runtime-private/);
      await expect(prepareRecoveryEnvironment(dir, dir, true)).rejects.toThrow("ENCRYPTION_KEY");
      await writeFile(path.join(dir, ".env.local"), "ENCRYPTION_KEY=runtime-private");
      await expect(prepareRecoveryEnvironment(dir, dir, true)).resolves.toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("S6-P1-4: archives the daemon-selected volumes and refuses a changed inventory", () => {
    const cmd = buildRemoteBackupCommand("docker-volumes", "archive.tar.gz");
    const sh = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
    const program = `set -eu
      root=$(mktemp -d); trap 'rm -rf "$root"' EXIT; export root; cd "$root"
      mkdir -p "$root/relocated/first" "$root/relocated/second"; printf hello > "$root/relocated/second/data"
      docker() {
        case "$1 $2" in
          'volume ls') printf 'first\\nsecond\\n'; if test -e "$root/changed"; then echo extra; fi;;
          'volume inspect') printf '["%s","%s/relocated/%s"]\\n' "\${!#}" "$root" "\${!#}";;
          'run --rm') for arg in "$@"; do case "$arg" in type=volume,src=*) n=\${arg#*src=}; n=\${n%%,*};; esac; done
            tar cf - -C "$root/relocated/$n" .; if test "$CHANGE" = 1; then touch "$root/changed"; fi;;
          *) return 1;; esac
      }
      export archive="$root/test.tar.gz"
      ( ${cmd.replaceAll("'archive.tar.gz'", '"$archive"')} )
      tar xzf "$archive" -C "$root" volumes/second.tar; tar xOf "$root/volumes/second.tar" ./data`;
    const run = (change: string) => spawnSync(sh, ["-c", program], { encoding: "utf8", env: { ...process.env, CHANGE: change } });
    const ok = run("0"); expect(ok.status, ok.stderr).toBe(0); expect(ok.stdout).toMatch(/VCH_VOLUME_ARCHIVE_SHA256 [a-f0-9]{64}\s+hello/);
    expect(run("1").status).not.toBe(0);
  });
  it("S6-P2-1: guards both phases with the same fail-closed backend classification", async () => {
    expect(OTHER_CLIENTS_SQL).toContain("backend_type IS NULL OR");
    const restore = await text("scripts/restore.mjs"); expect(restore).toContain("${OTHER_CLIENTS_SQL} INTO other"); expect(restore).toContain('"-c", OTHER_CLIENTS_SQL');
  });
  // S6-P2-3 is exercised in backup/__tests__/offsite-catch-up.integration.test.ts
  // at the commit/S3 boundary; S6-P2-4 in backup/__tests__/vps-backup-service.test.ts
  // aborts the immediate transfer while verifying that the local file survives.
  it("S6-P2-8: old ledger digests match only the approved candidate bytes, including CRLF", async () => {
    const name = "20260713213000_team_scope_and_ticket_links", old = "9f3fc80218bd4541cf1a158229c8846d6d0d672f51275217faae8288955d73a0";
    const sql = (await text(`prisma/migrations/${name}/migration.sql`)).replaceAll("\r\n", "\n");
    for (const file of [sql, sql.replaceAll("\n", "\r\n")]) expect(matchesAppliedMigration(name, old, file)).toBe(true);
    expect(matchesAppliedMigration(name, old, sql + "\n")).toBe(false);
  });
  it("S6-P2-9: pending DDL is a distinct signal and the deploy gate precedes migrate deploy", async () => {
    const deploy = await text("deploy.sh");
    expect(deploy.indexOf("--signal-pending-ddl")).toBeGreaterThan(0);
    expect(deploy.indexOf("preflight == 75")).toBeLessThan(deploy.indexOf("npx prisma migrate deploy"));
    expect(deploy).toContain('inactive|failed) ;; *) echo "Pending migrations require offline cutover.');
  });
  it("S6-P2-10: every added and removed foreign key survives the actual CI exclusion regex", async () => {
    const pattern = (await text(".github/workflows/ci.yml")).match(/grep -Ev '([^']*Renamed[^']*)'/)![1]!;
    const excluded = new RegExp(pattern); for (const change of ["[+] Added", "[-] Removed"]) expect(excluded.test(`  ${change} foreign key on columns (id)`)).toBe(false);
  });
});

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
