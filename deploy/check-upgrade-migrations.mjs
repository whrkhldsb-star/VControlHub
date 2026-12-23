// Inspect the same schema and env precedence as prisma.config.ts. This command
// reads the migration ledger and table estimates. Operators apply reviewed SQL separately.
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { config as dotenv } from "dotenv";
import { findBinary, pgConnection, resolveComposeDatabaseUrl, runBinary } from "../scripts/lib/backup-common.mjs";

// Retain warnings even before ANALYZE has populated table statistics.
export const LARGE_TABLE_ROW_THRESHOLD = 100_000;
export const LARGE_APPEND_ONLY_TABLES = [
  "audit_logs",
  "metric_snapshots",
  "traffic_snapshots",
  "jobs",
  "job_events",
  "ai_messages",
  "notifications",
  "share_access_logs",
];

export async function largeTables(read, schema, threshold = LARGE_TABLE_ROW_THRESHOLD) {
  if (!Number.isSafeInteger(threshold) || threshold < 1) throw new Error("Invalid LARGE_TABLE_ROW_THRESHOLD");
  const { stdout } = await read(`SELECT coalesce(json_agg(c.relname), '[]')
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = '${schema.replaceAll("'", "''")}' AND c.relkind IN ('r', 'p')
      AND c.reltuples >= ${threshold}`);
  return new Set(JSON.parse(stdout).map(name => name.toLowerCase()));
}

/** One CREATE INDEX statement: strip comments and collapse whitespace. */
function statementHeads(sql) {
  // Remove line and block comments, then split on top-level semicolons while
  // honouring quoted identifiers and strings (a literal ';' in a default value
  // must not split a statement).
  const heads = [];
  let current = "";
  let quote = null;
  let blockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    const next = sql[i + 1];
    if (blockComment) {
      if (char === "*" && next === "/") { blockComment = false; i++; }
      continue;
    }
    if (!quote && char === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (!quote && char === "/" && next === "*") { blockComment = true; i++; continue; }
    if (quote) {
      current += char;
      if (char === quote) {
        if (next === quote) { current += next; i++; }
        else quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    if (char === ";") { heads.push(current); current = ""; continue; }
    current += char;
  }
  if (current.trim()) heads.push(current);
  return heads.map((head) => head.replace(/\s+/g, " ").trim()).filter(Boolean);
}

// Matches "CREATE [UNIQUE] INDEX [IF NOT EXISTS] [name] [IF NOT EXISTS] ON [ONLY] table(" or "... table ("
const indexTarget = /^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?(?:(?:"[^"]+"|[A-Za-z_][\w$]*) )?(?:IF NOT EXISTS )?ON (?:ONLY )?([^ (]+)[ (]/i;
const concurrentIndexHead = /^CREATE (?:UNIQUE )?INDEX CONCURRENTLY\b/i;

/** Warn per statement without changing migration approval (see docs/ci-gates.md). */
export function largeIndexWarnings(sql, migrationName, estimatedLarge = new Set()) {
  const warnings = [];
  for (const head of statementHeads(sql)) {
    if (concurrentIndexHead.test(head)) continue;
    const match = indexTarget.exec(head);
    if (!match) continue;
    // Last dotted component of the (possibly schema-qualified, possibly
    // quoted) table name, normalised for the allow-list comparison.
    const table = match[1].replaceAll('"', "").split(".").pop().toLowerCase();
    if (LARGE_APPEND_ONLY_TABLES.includes(table) || estimatedLarge.has(table)) {
      warnings.push({
        migration: migrationName,
        table,
        statement: head.slice(0, 200),
        reason: "plain CREATE INDEX on a large table blocks writes for the whole index build",
      });
    }
  }
  return warnings;
}

// The tokenizer represents quoted identifiers and strings by their opening quote.
const identifier = /(?:[A-Z_][\w$]*|")/.source;
const tableHeader = new RegExp(`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?${identifier}(?: \\. ${identifier})* `);
const addColumn = new RegExp(`^ADD COLUMN (?:IF NOT EXISTS )?${identifier} ${identifier}(?: |$)`);
function isAdditiveTableAction(action) {
  if (!addColumn.test(action)) return false;
  // Column-level constraints can restrict the old writer just like ADD CONSTRAINT.
  if (/ (?:CHECK|PRIMARY KEY|UNIQUE|EXCLUDE|REFERENCES)(?: |$)/.test(action)) return false;
  if (!/ NOT NULL(?: |$)/.test(action)) return true;
  // A rolled-back application omits this column on INSERT.
  return / DEFAULT /.test(action) && !/ DEFAULT (?:\( )*NULL(?: |$)/.test(action);
}

function hasOnlyAdditiveTableActions(words) {
  const closing = [];
  let start = 0;
  for (let i = 0; i <= words.length; i++) {
    const word = words[i];
    if (word === "(") closing.push(")");
    else if (word === "[") closing.push("]");
    else if (word === ")" || word === "]") {
      if (closing.pop() !== word) return false;
    } else if (i === words.length || (word === "," && closing.length === 0)) {
      let action = words.slice(start, i).join(" ");
      if (start === 0) action = action.replace(tableHeader, "");
      if (!isAdditiveTableAction(action)) return false;
      start = i + 1;
    }
  }
  return closing.length === 0;
}

// Preserve identifier spelling for proofs involving a table created earlier
// in this migration. IF NOT EXISTS could refer to an existing object.
function tableName(tokens, start) {
  const parts = [];
  let at = start;
  while (/^(?:[A-Za-z_][\w$]*|"(?:[^"]|"")*")$/.test(tokens[at] ?? "")) {
    const value = tokens[at++];
    parts.push(value.startsWith('"') ? value.slice(1, -1).replaceAll('""', '"') : value.toLowerCase());
    if (tokens[at] !== ".") break;
    at++;
  }
  return { key: JSON.stringify(parts), next: at };
}

// Recognise simple additive DDL only. Tokenize before classifying so comments,
// quoted identifiers, strings and multi-action ALTER statements keep their boundaries.
// Procedural SQL and unknown syntax require review, including dynamic EXECUTE.
export function isAutomaticMigration(sql) {
  const token = /\s+|--[^\r\n]*|\/\*[^]*?\*\/|"(?:[^"]|"")*"|'(?:[^'\\]|'')*'|[A-Za-z_][\w$]*|\d+(?:\.\d+)?|[(),.;:[\]+=-]/gy;
  let words = [];
  let raw = [];
  const newTables = new Set();
  function additive() {
    if (!words.length) return true;
    const stmt = words.join(" ").replace(/ ON (?:DELETE|UPDATE) (?:SET (?:NULL|DEFAULT)|NO ACTION|CASCADE|RESTRICT)\b/g, "");
    if (words[0] === "ALTER" && words[1] === "TABLE") {
      if (!hasOnlyAdditiveTableActions(words)) return false;
    } else if (stmt.startsWith("CREATE UNIQUE INDEX ")) {
      const table = tableName(raw, words.indexOf("ON") + 1);
      if (!newTables.has(table.key) || raw[table.next] !== "(") return false;
    } else if (!/^(?:CREATE (?:TABLE|INDEX|TYPE) |ALTER TYPE .*? ADD VALUE )/.test(stmt)) return false;
    if (words[0] === "CREATE" && words[1] === "TABLE") {
      const table = tableName(raw, 2);
      for (let i = 0; i < words.length; i++) {
        if (words[i] !== "REFERENCES") continue;
        const ref = tableName(raw, i + 1);
        if (ref.key !== table.key && !newTables.has(ref.key)) return false;
      }
      if (words[2] !== "IF" && raw[table.next] === "(") newTables.add(table.key);
    }
    return !/\b(?:DROP|DELETE|UPDATE|TRUNCATE|INSERT|MERGE|EXECUTE|CALL|SELECT|RENAME|DETACH|USING|REPLACE|INHERIT)\b/.test(stmt)
      && !/\bALTER\b/.test(stmt.replace(/^ALTER /, ""));
  }
  for (let at = 0; at < sql.length;) {
    const match = token.exec(sql);
    if (!match || match.index !== at) return false;
    at = token.lastIndex;
    const value = match[0];
    if (value.startsWith("/*")) {
      if (value.indexOf("/*", 2) !== -1) return false;
    } else if (/^\s|^--/.test(value)) {
      continue;
    } else if (value === ";") {
      if (!additive()) return false;
      words = [];
      raw = [];
    } else {
      raw.push(value);
      words.push(/^["']/.test(value) ? value[0] : value.toUpperCase());
    }
  }
  return additive();
}

const COMPATIBLE_APPLIED_CHECKSUMS = new Map([
  ["20260713213000_team_scope_and_ticket_links", new Set(["9f3fc80218bd4541cf1a158229c8846d6d0d672f51275217faae8288955d73a0", "aac79845b10a6ab74350a5bc5a4ec168fc88aac445e70a5d6601136cd37812cb"])],
  ["20260618100000_add_media_upload_sessions_55c", new Set([
    "cce7ddbd69e4f2ce966f1da45a1023e6b9ccde44cd5a5a486390f194fc84143e",
    "46cc4cf1a9335048ee7f3363885ca0975c954899fd0fadbb8e6ac7ac758ea7fc",
    "726dbc797500287aec89fc333aa12d2a3a8b49eaf655643a9d499df4269e4a17",
    "187cfea12743a506c609c65acef7d2d35b2d1a1358ab20168bbb58f66075e28b",
  ])],
]);

const compatibleCandidates = new Map([
  ["20260713213000_team_scope_and_ticket_links", new Set(["ea718126c07d113c19b60cefdf70c03250f08bf42c4c83bc3f703fc58ef3acc3", "5227a1312d9a28bf40138e907f1fac03fbf45e9174fe6f12f3d4067d71c2c3cf"])],
  ["20260618100000_add_media_upload_sessions_55c", new Set(["79316afecac018b5194400af4c0c52809ae7be91d94bb64389a76c61da76fbad", "2c99922d73ce2d6a030891e83016b14d98f57fa19b937f6228d7b64ecd990b8e"])],
]);
const sha256 = text => createHash("sha256").update(text).digest("hex");
/** Beside the SQL it stands for: whoever reviewed a migration that is not merely additive writes its digest there (`npm run prisma:approve`). */
const REVIEWED = "reviewed.sha256";
const digestOf = sql => sha256(sql.replaceAll("\r\n", "\n"));

/** The digest a person has reviewed, or null. A later change of the SQL no longer matches it. */
export async function reviewedDigest(directory) {
  try {
    return (await readFile(path.join(directory, REVIEWED), "utf8")).trim();
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function isApprovedPendingMigration(sql, reviewed) {
  return reviewed === null ? isAutomaticMigration(sql) : digestOf(sql) === reviewed;
}

export function matchesAppliedMigration(name, expected, sql) {
  const lfSql = sql.replaceAll("\r\n", "\n");
  const crlfSql = lfSql.replaceAll("\n", "\r\n");
  if ([sql, lfSql, crlfSql].some(text => sha256(text) === expected)) return true;
  return COMPATIBLE_APPLIED_CHECKSUMS.get(name)?.has(expected) === true && compatibleCandidates.get(name)?.has(sha256(sql)) === true;
}

/**
 * Compare the release's migrations with the target ledger. Integrity failures
 * always stop the upgrade. Pending SQL that is neither additive nor reviewed
 * stops it too, unless an operator who reviewed it passes allowUnreviewed.
 * Resolves true when migrations are pending.
 */
export async function checkPending({ allowUnreviewed = false } = {}) {
  for (const file of [".env.runtime", ".env.local", ".env"]) dotenv({ path: file, quiet: true });
  const effectiveDatabaseUrl = resolveComposeDatabaseUrl(process.env);
  if (!effectiveDatabaseUrl) throw new Error("DATABASE_URL is required to identify pending migrations");
  const url = new URL(effectiveDatabaseUrl);
  const targetSchema = url.searchParams.get("schema") || "public";
  const schema = targetSchema.replaceAll('"', '""');
  const { connArgs, childEnv } = pgConnection(process.env);
  const schemaName = targetSchema.replaceAll("'", "''");
  const inspect = `SELECT CASE
    WHEN to_regclass(format('%I.%I', '${schemaName}', '_prisma_migrations')) IS NOT NULL THEN 'ledger'
    WHEN EXISTS (SELECT FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_depend d
      ON d.refclassid = 'pg_catalog.pg_namespace'::regclass AND d.refobjid = n.oid
      WHERE n.nspname = '${schemaName}')
      OR EXISTS (SELECT FROM pg_catalog.pg_largeobject_metadata) THEN 'untracked'
    ELSE 'empty' END`;
  const psql = await findBinary("psql");
  if (!psql) throw new Error("PostgreSQL client psql is required to inspect the target database");
  const read = query => runBinary(psql, [...connArgs, "-XAt", "-v", "ON_ERROR_STOP=1", "-c", query], { env: childEnv });
  const state = (await read(inspect)).stdout.trim();
  if (state === "empty") return true;
  if (state !== "ledger") throw new Error("Target database is not empty and the selected schema has no migration ledger");
  const query = `SELECT coalesce(json_agg(json_build_object('name', migration_name, 'checksum', checksum, 'done', finished_at IS NOT NULL)), '[]') FROM "${schema}"."_prisma_migrations" WHERE rolled_back_at IS NULL`;
  const { stdout } = await read(query);
  const applied = new Map();
  for (const row of JSON.parse(stdout)) {
    if (!row.done) throw new Error(`Unfinished migration ${row.name}`);
    applied.set(row.name, row.checksum);
  }

  const estimatedLarge = await largeTables(read, targetSchema, Number(process.env.LARGE_TABLE_ROW_THRESHOLD ?? LARGE_TABLE_ROW_THRESHOLD));
  const dir = path.resolve("prisma/migrations");
  const entries = await readdir(dir, { withFileTypes: true });
  let pendingDdl = false;
  for (const entry of entries) {
    if (entry.name === "migration_lock.toml" && entry.isFile()) continue;
    if (!entry.isDirectory()) throw new Error(`Unexpected migration entry ${entry.name}`);
    const sql = await readFile(path.join(dir, entry.name, "migration.sql"), "utf8");
    if (applied.has(entry.name)) {
      const expected = applied.get(entry.name);
      if (!matchesAppliedMigration(entry.name, expected, sql)) throw new Error(`Changed applied migration ${entry.name}`);
      applied.delete(entry.name);
    } else {
      if (!isApprovedPendingMigration(sql, await reviewedDigest(path.join(dir, entry.name)))) {
        if (!allowUnreviewed) throw new Error(`Pending migration ${entry.name} contains destructive or unrecognised SQL`);
        console.warn(`[upgrade-preflight] unreviewed-migration-allowed ${JSON.stringify({ migration: entry.name })}`);
      }
      pendingDdl = true; // Even additive ALTER TABLE can take an ACCESS EXCLUSIVE lock.
      for (const warning of largeIndexWarnings(sql, entry.name, estimatedLarge)) {
        console.warn(`[upgrade-preflight] index-lock-warning ${JSON.stringify(warning)}`);
      }
    }
  }
  if (applied.size) throw new Error("Installed database contains migrations missing from this release");
  return pendingDdl;
}

async function approve(name) {
  const directory = path.resolve("prisma/migrations", path.basename(name));
  const sql = await readFile(path.join(directory, "migration.sql"), "utf8");
  if (isAutomaticMigration(sql)) return console.log("Merely additive: it needs no approval.");
  await writeFile(path.join(directory, REVIEWED), `${digestOf(sql)}\n`);
  console.log(`Reviewed: ${path.basename(name)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const approving = process.argv.indexOf("--approve");
  if (approving > 0) await approve(process.argv[approving + 1] ?? "");
  else checkPending().then(pending => {
    if (pending && process.argv.includes("--signal-pending-ddl")) process.exitCode = 75;
  }).catch(error => {
    console.error("Automatic upgrade stopped. Manual migration review and confirmation required.", error.message);
    process.exitCode = 1;
  });
}
