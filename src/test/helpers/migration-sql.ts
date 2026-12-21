import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";

/**
 * Runs one migration's statements, in order, against the migrated test database, where it already ran on empty
 * tables. `scope` replaces each named table with a view of the suite's own rows (`table: SQL condition`) while the
 * statements run, so a data migration converts only the suite's fixtures even while other suites share the database.
 */
export async function applyMigrationSql(name: string, scope: Record<string, string> = {}) {
  const sql = readFileSync(path.resolve("prisma/migrations", name, "migration.sql"), "utf8");
  const statements = sql.replaceAll("\r\n", "\n").split("\n").filter(line => !line.trimStart().startsWith("--")).join("\n")
    .split(/;\s*(?:\n|$)/).map(statement => statement.trim()).filter(Boolean);
  const connectionString = process.env.DATABASE_URL!;
  const schema = parseDatabaseSchema(connectionString);
  const views = `migration_scope_${randomUUID().replaceAll("-", "")}`;
  const scoped = Object.entries(scope);
  const client = new Client({ connectionString });
  await client.connect();
  try {
    if (scoped.length) await client.query(`CREATE SCHEMA ${views}`);
    for (const [table, condition] of scoped) {
      await client.query(`CREATE VIEW ${views}."${table}" AS SELECT * FROM "${schema}"."${table}" WHERE ${condition}`);
    }
    await client.query(`SET search_path TO ${scoped.length ? `${views}, ` : ""}"${schema}"`);
    for (const statement of statements) await client.query(statement);
  } finally {
    if (scoped.length) await client.query(`DROP SCHEMA IF EXISTS ${views} CASCADE`);
    await client.end();
  }
}
