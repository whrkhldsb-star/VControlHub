// Inspect the same schema and env precedence as prisma.config.ts. This command
// reads the migration ledger and table estimates. Operators apply reviewed SQL separately.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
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
const reviewedMigrations = new Map([
  ["20261202160000_repair_custom_schema_columns_and_constraints", "5fe2b6840401ee590e9de419598b6fd34d1f1bb36776421224c76338771e5c96"],
  ["20261211120100_t3_command_history", "86c93a7963d90904822185b86b6835c1f389693ee9d090625e513e5930702165"],
  ["20261211120200_t3_incident_order", "17cb438b75f5bf5206e3b20e690ea6c06f0f70375330f0a18231af2662928f74"],
  ["20261212091000_job_detail_constraints", "2d76b2afbe068e03242fc2730a3cbfd0725e8dd61a93d57a98bf6c2e7d4a2948"],
  ["20261212120000_add_job_target_server_id", "75008f8492a9bae6cd8a0dc1de462a805f90b0551815b8b9b61408dd2b077001"],
  ["20261212150000_backfill_download_job_target_server_id", "2c56ee29cc029a53e2ebb8cf8d90e4ae7ab82cc743a3e3e452cb2f60236e0338"],
  ["20261213010000_typed_operational_state_tables", "229d21e3a8316cad997bfc4ea480948f104f88d307cb799f589146f92324b1f1"],
  ["20261213020000_backfill_cost_budget_alert_deliveries", "9f17ffa11cfad4a3dd5591029c0adb7af67448b844210308aa968b55c8eb53c1"],
  ["20261213030000_server_agent_job_claim_credential", "b569ad2dfefd132db681220c7a14715eb0ab3bd26c813c900f586b010cfbca76"],
  ["20261214010000_vps_backup_job_link_and_retention_intent", "69344168c6e0895f2ac6bbf3863dece6e2270f4563ad2f8cca8fa5caabb632bc"],
  ["20261220020000_snippet_scope_and_customer", "242b1256b93d1f7ba6d89622084dfebeff184285bffc7d8a6d4ee7df2ce20a47"],
  ["20261220120000_command_cancellation_source", "67075ec8c684221f1367555da4880bf0ace8173e0fc5d7e7d7ea2d137b47e050"],
  ["20261221010000_operational_settings_rows_to_typed_tables", "da03f1069976e9ae8f5cb5d908bf4c0f5680d7e172bc25eeb258d98b92235767"],
  ["20261221010100_job_targets_and_detail_links", "e89ebac65aba8be6d859fc8111d3cdb3deec64aa6e7b487309b6693c679f8c56"],
  ["20261221010200_fail_direct_downloads_of_earlier_launchers", "6653c43cd934675c1a8ed0ffe0c6d7137c63f901aff826cb2e96124da0f5a62b"],
  ["20261221010300_command_keys_and_hosted_action_links", "099563a3e48df106fdeb519c7e831ef75e422914d07104de16683a43cebabde5"],
  ["20261221030000_itsm_receipts_of_prefixed_sender_ids", "1c4d25e7f426cf8b6c52fc6485bfd21440445e571836dead2868c885c90e975d"],
  ["20261221030100_alert_rule_stamps_without_per_server_state", "bde7237ac1185d3305e6b403b0940dc7afbe61362e672c83b0fed6209c47ad60"],
  ["20261221030200_metric_samples_before_recorded_intervals", "5c968f075fd88c989d6cbf6a19b81a22d86300ec965dae8a948bfaf97c500742"],
  ["20261221050000_metric_samples_require_interval", "09b418b6af915ce5a0b5cc473071946b5a4f46d9bd5390974c19afdaaea9a900"],
  ["20261221050100_command_requests_before_recorded_origins", "2bc1089f73e58964ee16b4735b8ba74b0a45c5edc6b6f16945c584b38b6434d3"],
  ["20261221050200_file_write_fences_before_recorded_shares", "f617e48dc7d1991d25f43c3b7b75a3ace4cd396b63abae22259e8eb496e988b5"],
  ["20261222010000_ai_tool_replies_keyed_by_their_card", "c7b8086507acd904901b20a6651a8d44078fdda6114f35b4cb706e444d81f2f2"],
  ["20261222010100_ai_cards_linked_to_a_command_of_another_customer", "326be81708c7ab012286b9b51ec7462d1ea225e11f3865fc5260fa76a7f1db39"],
  ["20261222010200_ai_cards_rejected_before_their_completion_time", "d78f6d06af17d2c970492ba8f471c9ba57d4a64a167fc762a7cbddcb5e9f2542"],
  ["20261222010300_ai_cards_before_recorded_effective_risk", "601133fee233b5312a8708c000290c6a6a1c5907eb3eca7cf2bd3b8438bb5c3f"],
  ["20261222010400_ai_cards_require_effective_risk", "e549c14b02c89c338b485db88658217172fa1174e5a5a8ecccb5fdc5dc2cd7b8"],
  ["20261222010600_knowledge_documents_left_pending", "56a198e30bb19b78cb5c8dffb19cb00d5e77bae6697233ad12f7a43576258c9c"],
  ["20261222010700_ai_ops_actions_before_recorded_approvals", "504332409d75f6678839ff6049d1d5edad630940b414560a5473a572e7b2f942"],
  ["20261222010800_ai_ops_scans_that_lost_their_lease", "b2f80e3cbaa5acd585aa1144fb1dbe45e8f9a5e4ec6733efc38bad59fcf9c2ad"],
  ["20261222010900_ai_provider_model_lists_before_the_id_rule", "e93e7a1b6750070e8ba7754bbc3369e71ed80f96519ae67228ae3ed8ff64c1db"],
  ["20261222020000_command_requests_require_origin", "8989fea8735501d8ce67e3dc378bb7bb7e8286a5c087ffed6049258a947d3f74"],
  ["20261222020100_alert_rules_drop_rule_wide_match_stamp", "25386e4ff55777d17f7e32f238ecf7316b9d627c8fb5baf68fdcc8567d55823d"],
  ["20261222020200_alert_rule_lists_never_null", "42b725f74397447fc8224e5865473c550f2cb1bb2bd7a0aa4bd849687dfdea78"],
  ["20261222020300_alert_incidents_escalated_before_the_window_snapshot", "99fcec24a25992eb5992744edafb875a92547646979dbad91dbe324d5e96ea1a"],
  ["20261222020400_platform_offsite_receipts_before_recorded_verification", "6b91df779d6225e94533d664663cabbef4d7286e22b89d7858a659b90432469f"],
  ["20261222020500_offsite_deletions_of_the_null_version", "d9ee1084257c5ca1ca7a48b455baae15406114fe456afcbe95c5636b3c40d74f"],
  ["20261222020600_backup_restore_jobs_of_earlier_releases", "2da3803ef4b98daedef090bbced9bc5c259ddcb32f5790486f962ff416305699"],
  ["20261222020700_command_journal_lines_stored_as_english_sentences", "c5b0d1aafa7a495c93355ea99bda9761dcdd4021919cdcda7eae4484f91440e8"],
  ["20261222020800_command_enqueue_notices_without_the_ssh_channel", "73073ba2901b2225746c37048112b8ff8f10006ef7154a4e867eb48c8916f84d"],
  ["20261222020900_settings_rows_before_recorded_writers", "1917a7fe54829f0fa0a78ee4577f2d2a69441942c86eb1b5d53c5fd67c6577f3"],
  ["20261222021000_offsite_numbers_stored_blank", "48c4c2529213efd2433f650ba8caaae4c8a9116059aee0277fa38f95124c4820"],
  ["20261222021100_alert_incidents_reopened_before_their_round_was_stamped", "15f8e37820d846e85f6e48e96ba40361211f35ed020136486da9573c45cf6d81"],
  ["20261222030000_jobs_running_without_a_lease", "81957f8824645f5b3914e74c6ed70a3238f0de304d6c1eab80937e75594858a9"],
  ["20261222030100_quick_service_jobs_of_the_hyphenated_type", "1a6ae21bb54d30b8aabfd03d778a87b5ccdd513dc47dfa9cc279ce1e1a20f9a7"],
  ["20261222030200_agent_jobs_claimed_without_a_lease", "98285361ae75d7830fcf6f9b2f70c9098f4f9af4f42824b3888a304ed79ac2d9"],
  ["20261222030300_playbook_messages_of_earlier_workers", "e436bf5f4fba55470450a5b91ecba8db8868694730ea055a0e91c2141bb25d9a"],
  ["20261222030400_deployment_runs_submitted_before_their_link", "451a424894c37a1b5c438d847aa7686ae12b8539f8e57351734c38e31b0509aa"],
  ["20261222030500_file_proxies_stopped_without_confirmation", "1b1b0f9c11979df6db49bc5e94c9d1d5fb32c51891752e4f34275c4213a4a0d0"],
  ["20261222030600_quick_service_replacements_without_previous_state", "f6b5305e44f5ab3165e404102d02823eadd5306934267f9b563d946af4218165"],
  ["20261222030700_windows_profiles_pinned_only_on_their_drive", "df5fe3b9a0c5b26813b8f95661d013115d65527d0d5e108a7c026f521f6ebfae"],
  ["20261222030800_two_way_sync_jobs_storing_delete_orphans", "11406e79df13ba831decadb73be53525cc68fa26e8bbee696593901581768885"],
  ["20261222030900_media_items_without_their_file_entry", "14caf1fb604d92be4cec3fe48e2f07cc0020f28254695c21da332335dff8bee9"],
  ["20261222031000_upload_sessions_before_immutable_chunks", "fd9a44ae8d0ca33ae8327db6bcea587586b6cd6ad69b314d09ab9bc295f36a4d"],
  ["20261222031100_itsm_deliveries_of_earlier_releases", "02e897a2ee098ded48cc07759df2d7944a89b2982c801ffe5c00f09d98c90758"],
  ["20261222031200_relay_downloads_paused_without_a_deadline", "9d1b2264010c995351150f3d09da2906c9b2b0c3aa4ee8082a112bc9157826c0"],
  ["20261222031300_itsm_events_finished_without_a_terminal_time", "c19fc4ed90d21809a9a1f03843dc83974a818d7f5fc26cd2c871245c5243da31"],
  ["20261222031400_deployment_runs_relinked_with_a_completion_time", "c33d1b0463962dda611cf18e0f8beb5482c57ccd68173842c24001ef586cdd3d"],
  ["20261222031500_offsite_receipts_naming_the_null_version", "1695a48b379ec950e693a72fdfb93d7156410c885c5e22a911319a33236af7eb"],
  ["20261223050000_stored_notices_say_server", "c0c6b3d5bc817ca29c37b22698ce9b2bdd7fc29729a43e3df38002da20c9b5fe"],
  ["20261224010000_server_service_watches", "898d2053adff60763daa5498b1d04319c2ff639018866ad828192b25e9421208"],
]);

export function isApprovedPendingMigration(name, sql) {
  const digest = reviewedMigrations.get(name);
  return digest ? sha256(sql.replaceAll("\r\n", "\n")) === digest : isAutomaticMigration(sql);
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
      if (!isApprovedPendingMigration(entry.name, sql)) {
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkPending().then(pending => {
    if (pending && process.argv.includes("--signal-pending-ddl")) process.exitCode = 75;
  }).catch(error => {
    console.error("Automatic upgrade stopped. Manual migration review and confirmation required.", error.message);
    process.exitCode = 1;
  });
}
