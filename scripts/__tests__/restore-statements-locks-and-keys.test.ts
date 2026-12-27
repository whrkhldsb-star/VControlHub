import { createBackupKeyCheck } from "../lib/backup-key.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPsqlMetaCommandFilter, triggerFunctions } from "../lib/dump-filter.mjs";
import { OTHER_CLIENTS_SQL } from "../restore.mjs";
import { prepareRecoveryEnvironment } from "../lib/restore-environment.mjs";
import { acquireComposeLock } from "../lib/restore-lock.mjs";

const text = (p: string) => readFile(path.resolve(p), "utf8");
const migrated = triggerFunctions(path.resolve("prisma/migrations"));
async function filter(s: string, targetSchema = "Tenant", functions?: Map<string, Set<string>>) {
  const bytes = Buffer.from(s);
  const chunks = Array.from({ length: Math.ceil(bytes.length / 3) }, (_, i) => bytes.subarray(i * 3, i * 3 + 3));
  const options = { targetSchema, functions: functions ?? await migrated };
  return Buffer.concat(await Array.fromAsync(createPsqlMetaCommandFilter(options)(chunks))).toString();
}
afterEach(() => vi.unstubAllEnvs());

it("restores the pg_dump function and servers trigger that bind retiring Agent claims", async () => {
  const migration = await text("prisma/migrations/20261213030000_server_agent_job_claim_credential/migration.sql");
  const body = migration.replaceAll("\r\n", "\n").split("$$")[1];
  const sql = `CREATE TYPE public."ServerManagementMode" AS ENUM ('DIRECT', 'AGENT');
CREATE FUNCTION public.vch_bind_retiring_agent_claims() RETURNS trigger
    LANGUAGE plpgsql
    AS $$${body}$$;
CREATE TRIGGER bind_retiring_agent_claims AFTER UPDATE OF "agentTokenHash", "managementMode" ON public.servers FOR EACH ROW WHEN (((old."agentTokenHash" IS NOT NULL) AND ((new."agentTokenHash" IS DISTINCT FROM old."agentTokenHash") OR (new."managementMode" <> 'AGENT'::public."ServerManagementMode")))) EXECUTE FUNCTION public.vch_bind_retiring_agent_claims();
`;
  const restored = await filter(sql, "public");
  expect(restored).toContain("CREATE FUNCTION public.vch_bind_retiring_agent_claims()");
  expect(restored).toContain("CREATE TRIGGER bind_retiring_agent_claims AFTER UPDATE");
  await expect(filter(sql.replace("RETURN NULL", "RETURN NEW"), "public")).rejects.toThrow(/unsafe SQL/);
});

it("restores a trigger function with every body its migrations have given it, and with no other", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vch-migrations-"));
  try {
    const migrate = async (name: string, verb: string, body: string) => {
      await mkdir(path.join(dir, name));
      await writeFile(path.join(dir, name, "migration.sql"), `${verb} FUNCTION vch_probe() RETURNS trigger LANGUAGE plpgsql AS $$${body}$$;\n`);
    };
    await migrate("20260101000000_probe", "CREATE", "BEGIN RETURN NEW; END");
    await migrate("20260201000000_probe_again", "CREATE OR REPLACE", "BEGIN RETURN NULL; END");
    const functions = await triggerFunctions(dir);
    const dump = (body: string) => `CREATE FUNCTION "Tenant".vch_probe() RETURNS trigger\n    LANGUAGE plpgsql\n    AS $$${body}$$;\n`;
    for (const body of ["BEGIN RETURN NEW; END", "BEGIN RETURN NULL; END"]) await expect(filter(dump(body), "Tenant", functions)).resolves.toContain(dump(body));
    await expect(filter(dump("BEGIN DELETE FROM jobs; RETURN NULL; END"), "Tenant", functions)).rejects.toThrow(/unsafe SQL/);
    await expect(filter(dump("BEGIN RETURN NEW; END"), "Tenant", new Map())).rejects.toThrow(/unsafe SQL/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("schema-scoped btree index restore", () => {
  it.each([
    'CREATE INDEX recent ON "Tenant".jobs USING btree ("teamId", "createdAt" DESC, id DESC);',
    'CREATE UNIQUE INDEX ordered ON "Tenant".jobs USING btree (id ASC NULLS FIRST, "name" DESC NULLS LAST);',
    'CREATE INDEX dates ON "Tenant".jobs ("start" NULLS LAST, "end" nulls first, id ASC);',
    'CREATE INDEX words ON "Tenant".jobs USING btree ("DESC" DESC, "NULLS" ASC, "a""b");',
    'CREATE INDEX file_entries_recycled_paths_idx ON "Tenant".file_entries USING btree ("storageNodeId", "relativePath") WHERE "isDeleted";',
  ])("preserves ordering in %s", async sql => {
    await expect(filter(sql + "\n")).resolves.toBe(sql + "\n");
  });

  it.each([
    "", "id,", "id DESC ASC", "id NULLS", "id NULLS LAST DESC", "id NULLS FIRST NULLS LAST",
    "lower(name)", "(SELECT secret FROM other.jobs)", "id::text", "id COLLATE other.c",
    "id DESC NULLS pg_sleep(1)", "id DESC) WHERE pg_sleep(1) IS NULL AND (true", "id); SELECT pg_sleep(1); --",
  ])("rejects malformed or executable index content %j", async columns => {
    await expect(filter(`CREATE INDEX bad ON "Tenant".jobs USING btree (${columns});\n`)).rejects.toThrow();
  });

  it("keeps other column lists and index targets restricted", async () => {
    await expect(filter('COPY "Tenant".jobs (id DESC) FROM stdin;\n\\.\n')).rejects.toThrow();
    await expect(filter('ALTER TABLE "Tenant".jobs ADD CONSTRAINT pk PRIMARY KEY (id ASC);')).rejects.toThrow();
    await expect(filter("CREATE INDEX bad ON other.jobs (id DESC);")).rejects.toThrow(/out-of-scope/);
    await expect(filter('CREATE INDEX bad ON "Tenant".jobs USING hash (id);')).rejects.toThrow();
  });

  // Any partial index restores, not only the one the schema has today: its predicate is read with the same
  // function-free boolean grammar as a trigger's WHEN clause.
  it.each([
    '"isDeleted"', '(NOT "isDeleted")', '("deletedAt" IS NULL)', '("isDeleted" OR true)',
    '((status = \'ACTIVE\'::text) AND ("teamId" IS NOT NULL))', '(kind = ANY (ARRAY[\'a\'::text, \'b\'::text]))',
  ])("restores a partial index on any table whose predicate is %s", async predicate => {
    const sql = `CREATE INDEX active_jobs ON "Tenant".jobs USING btree ("teamId", id) WHERE ${predicate};\n`;
    await expect(filter(sql)).resolves.toBe(sql);
  });

  it.each([
    "pg_sleep(1)", "(SELECT true)", '("isDeleted" AND lower(name) = \'x\')', "(id = ANY (ARRAY(SELECT 1)))",
    '"isDeleted"; SELECT pg_sleep(1)', '(other.secret IS NULL)', "",
  ])("rejects a partial predicate that could run code or read elsewhere: %j", async predicate => {
    const index = 'CREATE INDEX file_entries_recycled_paths_idx ON "Tenant".file_entries USING btree ("storageNodeId", "relativePath")';
    await expect(filter(`${index} WHERE ${predicate};`)).rejects.toThrow();
  });
});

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
  it.skipIf(process.platform !== "linux")("S6-P1-2: independent open descriptions contend until release", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aw6-lock-")); vi.stubEnv("VCH_RESTORE_LOCK_DIR", dir);
    try {
      const release = await acquireComposeLock();
      try {
        await expect(acquireComposeLock()).rejects.toThrow(/lock/);
        await expect(acquireComposeLock({ shared: true })).rejects.toThrow(/lock/);
      } finally { await release(); }

      const reader = await acquireComposeLock({ shared: true });
      try {
        await (await acquireComposeLock({ shared: true }))();
        await expect(acquireComposeLock()).rejects.toThrow(/lock/);
      } finally { await reader(); }
      await (await acquireComposeLock())();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("S6-P1-3: mismatched or missing archived keys refuse Compose FULL before import without logging keys", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aw6-key-"));
    vi.stubEnv("VCONTROLHUB_DEPLOY_MODE", "compose"); vi.stubEnv("ENCRYPTION_KEY", "runtime-private");
    try {
      await writeFile(path.join(dir, ".env.local"), "ENCRYPTION_KEY=source-private");
      const err = await prepareRecoveryEnvironment(dir, dir, true).then(() => "", (e: Error) => e.message);
      expect(err).toContain("host Compose .env"); expect(err).not.toMatch(/source-private|runtime-private/);
      expect(err).toContain("old key for backups made before rotation");
      await expect(prepareRecoveryEnvironment(dir, dir, true)).rejects.toThrow("ENCRYPTION_KEY");
      const encryptionKeyCheck = createBackupKeyCheck("runtime-private");
      const fresh = createBackupKeyCheck("runtime-private");
      expect(fresh.salt).not.toBe(encryptionKeyCheck.salt);
      expect(fresh.digest).not.toBe(encryptionKeyCheck.digest);
      await expect(prepareRecoveryEnvironment(dir, dir, true, { encryptionKeyCheck })).resolves.toBe("runtime-private");
      await expect(prepareRecoveryEnvironment(dir, dir, true, { encryptionKeyCheck: { ...fresh, digest: "0".repeat(64) } })).rejects.toThrow("ENCRYPTION_KEY");
      await writeFile(path.join(dir, ".env.local"), "ENCRYPTION_KEY=runtime-private");
      await expect(prepareRecoveryEnvironment(dir, dir, true)).resolves.toBe("runtime-private");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it.each([".env.runtime", "worker.env"])("checks both native target keys before a database-only restore using %s", async name => {
    const target = await mkdtemp(path.join(tmpdir(), "restore-target-"));
    const staging = await mkdtemp(path.join(tmpdir(), "restore-stage-"));
    vi.stubEnv("VCONTROLHUB_DEPLOY_MODE", "native");
    vi.stubEnv("RUNTIME_ENV_FILE", name === ".env.runtime" ? "" : name);
    vi.stubEnv("ENV_FILE", ".env.local");
    const check = async () => {
      await writeFile(path.join(staging, ".env.local"), "ENCRYPTION_KEY=original");
      return prepareRecoveryEnvironment(staging, target, true, { databaseOnly: true });
    };
    try {
      await writeFile(path.join(target, ".env.local"), "ENCRYPTION_KEY=original");
      await writeFile(path.join(target, name), "ENCRYPTION_KEY=different");
      await expect(check()).rejects.toThrow("Backups made before rotation need the old key");
      await writeFile(path.join(target, name), "ENCRYPTION_KEY=original");
      await expect(check()).resolves.toBe("original");
    } finally {
      await rm(staging, { recursive: true, force: true });
      await rm(target, { recursive: true, force: true });
    }
  });
  it.each(["ENV_FILE", "RUNTIME_ENV_FILE"])("requires a matching key in a custom %s before publishing a FULL restore", async setting => {
    const root = await mkdtemp(path.join(tmpdir(), "restore-custom-"));
    const staging = path.join(root, "staging");
    const target = path.join(root, "app");
    const external = path.join(root, "external.env");
    vi.stubEnv("VCONTROLHUB_DEPLOY_MODE", "native");
    vi.stubEnv("ENV_FILE", setting === "ENV_FILE" ? external : ".env.local");
    vi.stubEnv("RUNTIME_ENV_FILE", setting === "RUNTIME_ENV_FILE" ? "../external.env" : ".env.runtime");
    const prepare = async () => {
      await writeFile(path.join(staging, ".env.local"), "ENCRYPTION_KEY=source-private");
      return prepareRecoveryEnvironment(staging, target, true);
    };
    try {
      await Promise.all([mkdir(target), mkdir(staging)]);
      await writeFile(path.join(target, ".env.local"), "ENCRYPTION_KEY=destination-private");
      await writeFile(external, "ENCRYPTION_KEY=destination-private");
      const refusal = await prepare().then(() => "", (error: Error) => error.message);
      expect(refusal).toContain("custom " + setting);
      expect(refusal).not.toMatch(/source-private|destination-private/);
      expect(await readFile(external, "utf8")).toBe("ENCRYPTION_KEY=destination-private");
      await writeFile(external, "ENCRYPTION_KEY=source-private");
      await expect(prepare()).resolves.toBe("source-private");
      expect(await readFile(path.join(staging, ".env.local"), "utf8")).toBe("ENCRYPTION_KEY='source-private'");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("checks a process-only key when the archive has no environment file to restore", async () => {
    const target = await mkdtemp(path.join(tmpdir(), "restore-process-"));
    const staging = path.join(target, "staging");
    vi.stubEnv("VCONTROLHUB_DEPLOY_MODE", "native");
    vi.stubEnv("ENV_FILE", "");
    vi.stubEnv("RUNTIME_ENV_FILE", "");
    vi.stubEnv("DATABASE_URL", "postgresql://fixture@localhost/target");
    const prepare = async (key: string) => {
      vi.stubEnv("ENCRYPTION_KEY", key);
      await writeFile(path.join(staging, "recovery-encryption-key.json"), JSON.stringify({ version: 1, key: "original" }));
      return prepareRecoveryEnvironment(staging, target, true);
    };
    try {
      await mkdir(staging);
      await expect(prepare("different")).rejects.toThrow("process environment");
      await expect(prepare("original")).resolves.toBe("original");
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });
  it("S6-P2-1: guards both phases with the same fail-closed backend classification", async () => {
    expect(OTHER_CLIENTS_SQL).toContain("backend_type IS NULL OR");
    const restore = await text("scripts/restore.mjs"); expect(restore).toContain("${OTHER_CLIENTS_SQL} INTO other"); expect(restore).toContain('"-c", OTHER_CLIENTS_SQL');
  });
});
