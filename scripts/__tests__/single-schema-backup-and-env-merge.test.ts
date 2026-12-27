// @vitest-environment node
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { COMPOSE_DATABASE_URL_PLACEHOLDER, resolveDatabaseConnectionString } from "@/lib/config/connection-string";
import { pgConnection, pgDumpSchemaArgs, resolveComposeDatabaseUrl, stableInstallRoot } from "../lib/backup-common.mjs";
import { createPsqlMetaCommandFilter } from "../lib/dump-filter.mjs";
import { prepareRecoveryEnvironment } from "../lib/restore-environment.mjs";
import { applyStagedFiles } from "../lib/restore-file-overlay.mjs";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

async function runFilter(sql: string, options: { targetSchema: string }) {
  const filter = createPsqlMetaCommandFilter(options);
  const out: string[] = [];
  async function* chunks() {
    yield Buffer.from(sql, "latin1");
  }
  for await (const chunk of filter(chunks())) {
    out.push(chunk.toString("latin1"));
  }
  return out.join("");
}

describe("Backup isolation and installation environments", () => {

  describe("single-schema backup & restore isolation", () => {
    it("always passes --schema (including for public) so database-wide extensions/triggers/LOs are excluded", () => {
      expect(pgDumpSchemaArgs("public")).toEqual(["--schema", '"public"']);
      expect(pgDumpSchemaArgs("Hub")).toEqual(["--schema", '"Hub"']);
      expect(pgDumpSchemaArgs()).toEqual(["--schema", '"public"']);
    });

    it("creates missing custom target schema in restore.mjs resetSchemaSql before replaying filtered dump", () => {
      const restore = readText("scripts/restore.mjs");
      expect(restore).toContain("IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = s) THEN");
      expect(restore).toContain("EXECUTE format('CREATE SCHEMA %I', s);");
    });

    it("drops target-schema lifecycle DDL while preserving target objects and COPY data containing schema strings", async () => {
      const dump = [
        "SET statement_timeout = 0;",
        "SELECT pg_catalog.set_config('search_path', '', false);",
        "DROP SCHEMA IF EXISTS public;",
        "CREATE SCHEMA public;",
        "ALTER SCHEMA public OWNER TO postgres;",
        "COMMENT ON SCHEMA public IS 'standard public schema';",
        'CREATE TABLE public."User" (id text);',
        'COPY public."User" (id) FROM stdin;',
        "DROP SCHEMA tenant_b;",
        "CREATE TABLE tenant_b.notes (id text);",
        "\\.",
        "SELECT pg_catalog.setval('public.\"User_seq\"', 1, true);",
        "-- PostgreSQL database dump complete",
        "",
      ].join("\n");

      const filtered = await runFilter(dump, { targetSchema: "public" });
      expect(filtered).not.toContain("DROP SCHEMA IF EXISTS public;");
      expect(filtered).not.toContain("CREATE SCHEMA public;");
      expect(filtered).not.toContain("ALTER SCHEMA public OWNER TO postgres;");
      expect(filtered).not.toContain("COMMENT ON SCHEMA public");
      expect(filtered).toContain('CREATE TABLE public."User" (id text);');
      expect(filtered).toContain('COPY public."User" (id) FROM stdin;');
      // Inside COPY data, literal text mentioning another schema stays untouched
      expect(filtered).toContain("DROP SCHEMA tenant_b;");
    });

    it.each([
      "DROP SCHEMA IF EXISTS tenant_b;\n",
      'CREATE SCHEMA "TenantB";\n',
      "CREATE TABLE tenant_b.notes (id text);\n",
      'COPY tenant_b."User" (id) FROM stdin;\n\\.\n',
      "ALTER TABLE ONLY tenant_b.notes ADD PRIMARY KEY (id);\n",
      "DROP TABLE IF EXISTS tenant_b.notes;\n",
      "SELECT pg_catalog.setval('tenant_b.notes_id_seq', 4, true);\n",
      "SET search_path = tenant_b, pg_catalog;\n",
    ])("refuses legacy unfiltered dump statement touching another schema: %s", async (stmt) => {
      await expect(
        runFilter(stmt, { targetSchema: "public" }),
      ).rejects.toThrow(/out-of-scope schema/i);
    });
  });

  describe("Compose DATABASE_URL expansion for run/exec without clobbering custom URLs", () => {
    it("expands placeholder DATABASE_URL with percent-encoded credentials in both backup-common and pg-adapter", () => {
      const env = {
        VCH_COMPOSE_BUILD_DATABASE_URL: "1",
        DATABASE_URL: COMPOSE_DATABASE_URL_PLACEHOLDER,
        POSTGRES_USER: "custom/user",
        POSTGRES_PASSWORD: "p@ss/w#rd:1%",
        POSTGRES_HOST: "postgres",
        POSTGRES_PORT: "5432",
        POSTGRES_DB: "hub_prod",
      };
      const expected = "postgresql://custom%2Fuser:p%40ss%2Fw%23rd%3A1%25@postgres:5432/hub_prod";
      expect(resolveComposeDatabaseUrl(env)).toBe(expected);
      expect(resolveDatabaseConnectionString(COMPOSE_DATABASE_URL_PLACEHOLDER, env)).toBe(expected);

      const { connArgs, childEnv } = pgConnection(env);
      expect(connArgs).toEqual(["postgresql://custom%2Fuser@postgres:5432/hub_prod"]);
      expect(childEnv.PGPASSWORD).toBe("p@ss/w#rd:1%");
      expect(childEnv.DATABASE_URL).toBe(expected);
    });

    it("preserves explicit operator DATABASE_URL overrides", () => {
      const customUrl = "postgresql://ext_user:ext_pass@db.example.com:5432/ext_db?sslmode=require";
      const env = {
        VCH_COMPOSE_BUILD_DATABASE_URL: "1",
        DATABASE_URL: customUrl,
        POSTGRES_PASSWORD: "ignored",
      };
      expect(resolveComposeDatabaseUrl(env)).toBe(customUrl);
      expect(resolveDatabaseConnectionString(customUrl, env)).toBe(customUrl);
    });

    it("uses ENTRYPOINT in Dockerfile and exec \"$@\" for one-off commands in LF docker-entrypoint.sh", () => {
      const dockerfile = readText("Dockerfile");
      expect(dockerfile).toContain('ENTRYPOINT ["./docker-entrypoint.sh"]');
      expect(dockerfile).not.toContain('CMD ["./docker-entrypoint.sh"]');

      const ep = readText("docker-entrypoint.sh");
      expect(ep).not.toContain("\r\n");
      expect(ep).toContain('postgresql://vcontrolhub@postgres:5432/vcontrolhub');
      expect(ep).toContain('if [ "$#" -gt 0 ]; then\n  exec "$@"\nfi');
    });

    it("keeps env.ts and logging/index.ts free of pg/@prisma imports and resolves Compose placeholder in prisma.config.ts", () => {
      const envSrc = readText("src/lib/config/env.ts");
      const logSrc = readText("src/lib/logging/index.ts");
      const connSrc = readText("src/lib/config/connection-string.ts");
      for (const src of [envSrc, logSrc, connSrc]) {
        expect(src).not.toMatch(/from\s+["'](?:@prisma\/|pg\b|@\/lib\/db\/pg-adapter)/);
      }
      const prismaCfg = readText("prisma.config.ts");
      expect(prismaCfg).toContain("VCH_COMPOSE_BUILD_DATABASE_URL");
      expect(prismaCfg).toContain("postgresql://vcontrolhub@postgres:5432/vcontrolhub");
      expect(prismaCfg).not.toContain("@/lib/");
      expect(prismaCfg).not.toContain("./src/");
    });
  });

  describe("Windows versioned install lock and canonical root .env.local merge", () => {
    it("resolves stableInstallRoot for <root>/.vch-releases/current and checks it in backup.mjs", () => {
      const current = path.join("C:", "VControlHub", ".vch-releases", "current");
      expect(stableInstallRoot(current)).toBe(path.resolve(path.join("C:", "VControlHub")));
      expect(readText("scripts/backup.mjs")).toContain("stableInstallRoot(APP_DIR)");
    });

    it("merges the recovered key independently into the running release and canonical configuration", async () => {
      const install = await mkdtemp(path.join(tmpdir(), "restore-root-"));
      const app = path.join(install, ".vch-releases", "current");
      const staging = path.join(install, "staging");
      const local = path.join(install, ".env.local");
      vi.stubEnv("ENV_FILE", local);
      vi.stubEnv("RUNTIME_ENV_FILE", ".env.runtime");
      vi.stubEnv("VCONTROLHUB_DEPLOY_MODE", "native");
      try {
        await mkdir(app, { recursive: true });
        await mkdir(staging);
        await writeFile(local, "PORT=4020\nENCRYPTION_KEY=old");
        await writeFile(path.join(app, ".env.local"), "PORT=4010\nENCRYPTION_KEY=old");
        await writeFile(path.join(staging, ".env.local"), "PORT=4000\nENCRYPTION_KEY=recovered");
        await expect(prepareRecoveryEnvironment(staging, await realpath(app), true)).resolves.toBe("recovered");
        await applyStagedFiles(staging, app);
        expect(await readFile(local, "utf8")).toBe("PORT=4020\nENCRYPTION_KEY='recovered'");
        expect(await readFile(path.join(app, ".env.local"), "utf8")).toBe("PORT=4010\nENCRYPTION_KEY='recovered'");
      } finally {
        vi.unstubAllEnvs();
        await rm(install, { recursive: true, force: true });
      }
    });
  });
});
