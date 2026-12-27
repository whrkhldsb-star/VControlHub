/**
 * Release step: bring every stored secret an older release left into the form this release reads, once, under the
 * release migration lock (scripts/release-migrate.mjs runs scripts/seal-stored-secrets.ts after the migrations).
 *
 *   plain text                                                → sealed with ENCRYPTION_KEY
 *   three-segment ciphertext (fixed salt, before 2026-07-24)  → opened and sealed again in the salted envelope
 *   a platform secret stored as the encryption of nothing     → empty, which means unset
 *   an ITSM webhook URL or private header still in config     → moved into the connection's sealed credentials
 *
 * When anything needs rewriting, nothing is written until every stored secret in these columns opens with this
 * installation's ENCRYPTION_KEY: sealing under a key the services do not run with, or leaving ciphertext this release
 * no longer opens, would make a credential unreadable for good. A value that does not open stops the step, named by table, column and row id,
 * never by its value. Rows are rewritten in batches, each by a compare-and-swap on the value read; a second run finds
 * nothing to do and needs no key. Nothing secret is logged.
 *
 * compat(remove by 2027-06-30): for installations and backups from before 0.2.0; the three-segment form ends that day.
 */
import type { Prisma } from "@prisma/client";
import type { ClientBase } from "pg";

import { resealRecoveryCodes } from "@/lib/auth/two-factor-recovery";
import { config } from "@/lib/config/env";
import { encryptJsonCredentials } from "@/lib/crypto/json-credentials";
import { decrypt, encrypt, isEncrypted, isLegacyEnvelope, openIncomingSecret, resealStoredSecret, sealIncomingSecret } from "@/lib/crypto/service";
import { moveConfigSecretsIntoCredentials } from "@/lib/itsm/service";
import { INSTALL_REVEAL_PREFIX } from "@/lib/settings/internal-keys";
import { isSensitiveKey } from "@/lib/settings/schema";
import { resealStoredServerPassword, sealIncomingServerPassword, serverPasswordEnvelope } from "@/lib/ssh/ssh-key-crypto";
import { resealSyncRun, SYNC_RECEIPT_PREFIX } from "@/lib/sync/run-receipt";
import { isRecord } from "@/lib/type-guards";

export type SqlClient = Pick<ClientBase, "query">;

type Shape = "envelope" | "server-password" | "setting" | "recovery" | "sync" | "job";
type Column = { table: string; column: string; id: string; shape: Shape };

/** Every column whose secrets a release before this one may have stored in another form. */
const COLUMNS: readonly Column[] = [
  { table: "servers", column: "password", id: "id", shape: "server-password" },
  { table: "servers", column: "rdpPassword", id: "id", shape: "envelope" },
  { table: "SshKey", column: "privateKey", id: "id", shape: "envelope" },
  { table: "SshKey", column: "passphrase", id: "id", shape: "envelope" },
  { table: "User", column: "twoFactorSecret", id: "id", shape: "envelope" },
  { table: "ai_providers", column: "apiKey", id: "id", shape: "envelope" },
  { table: "cloud_billing_accounts", column: "credentialsEnc", id: "id", shape: "envelope" },
  { table: "itsm_connections", column: "credentialsEnc", id: "id", shape: "envelope" },
  // Only the rows isSensitiveKey names: the keys toStoredValue seals.
  { table: "settings", column: "value", id: "key", shape: "setting" },
];
const ITSM_CONFIG = "itsm_connections.config";

const webdavCredentials: Column = { table: "StorageNode", column: "webdavConfigEncrypted", id: "id", shape: "envelope" };

/** These additional stores have always used envelopes. Only rotation rewrites them. */
const ROTATION_COLUMNS: readonly Column[] = [
  ...COLUMNS,
  webdavCredentials,
  { table: "User", column: "twoFactorRecoveryCodes", id: "id", shape: "recovery" },
  { table: "sync_logs", column: "errorMessage", id: "id", shape: "sync" },
  { table: "jobs", column: "payload", id: "id", shape: "job" },
];

const PAGE = 500;
const BATCH = 100;
const ROUNDS = 3;
const LISTED_FAILURES = 20;

const envelopeOf = (column: Column, value: string) => column.shape === "server-password" ? serverPasswordEnvelope(value) : value;

/** The value this release stores for one that needs work; it throws when older ciphertext does not open. */
function sealed(column: Column, value: string): string {
  if (column.shape === "server-password") return sealIncomingServerPassword(value);
  if (column.shape === "envelope") return sealIncomingSecret(value);
  const plain = openIncomingSecret(value);
  return plain === "" ? "" : encrypt(plain);
}

type Found = { column: Column; id: string; value: string };
type Move = { id: string; config: Prisma.JsonValue; credentials: string };
type Plan = { verify: Found[]; work: Found[]; moves: Move[] };
type Failure = { at: string; id: string; reason: string };

const quote = (name: string) => `"${name}"`;
const label = (column: Column) => `${column.table}.${column.column}`;

async function* scanRows<Row extends { id: string }>(db: SqlClient, select: (after: string | null) => [string, unknown[]]) {
  let after: string | null = null;
  for (;;) {
    const [text, values] = select(after);
    const { rows } = await db.query<Row>(text, values);
    yield* rows;
    if (rows.length < PAGE) return;
    after = rows.at(-1)!.id;
  }
}

function columnRows(db: SqlClient, column: Column) {
  const id = quote(column.id);
  const field = quote(column.column);
  let value = field;
  let predicate = `${field} <> ''`;
  if (column.shape === "job") {
    value = `${field}->>'secrets'`;
    predicate = `jsonb_typeof(${field}) = 'object' AND ${field} ? 'secrets'`;
  } else if (column.shape === "recovery") {
    value = `${field}::text`;
    predicate = `${field} IS NOT NULL`;
  } else if (column.shape === "sync") {
    predicate = `${field} LIKE '${SYNC_RECEIPT_PREFIX}%'`;
  }
  return scanRows<{ id: string; value: string }>(db, after => [
    `SELECT ${id} AS id, ${value} AS value FROM ${quote(column.table)}
     WHERE ${predicate} AND ($1::text IS NULL OR ${id} > $1) ORDER BY ${id} LIMIT ${PAGE}`, [after],
  ]);
}

async function scan(db: SqlClient, verifyRestored = false): Promise<Plan> {
  const plan: Plan = { verify: [], work: [], moves: [] };
  for await (const row of scanRows<{ id: string; config: Prisma.JsonValue; credentials: string }>(db, after => [
    `SELECT id, config, "credentialsEnc" AS credentials FROM itsm_connections WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT ${PAGE}`, [after],
  ])) {
    if (moveConfigSecretsIntoCredentials(row.config, {})) plan.moves.push(row);
  }
  // A connection whose config moves gets its credentials opened and sealed with the move.
  const moving = new Set(plan.moves.map(move => move.id));
  for (const column of COLUMNS) {
    for await (const row of columnRows(db, column)) {
      if (column.shape === "setting" && !isSensitiveKey(row.id)) continue;
      if (column.table === "itsm_connections" && moving.has(row.id)) continue;
      const found = { column, ...row };
      const envelope = envelopeOf(column, row.value);
      // GCM keeps the length: an envelope without ciphertext is an empty string, whatever key sealed it.
      if (!isEncrypted(envelope)) plan.work.push(found);
      else if (column.shape === "setting" && envelope.endsWith(":")) plan.work.push(found);
      else if (verifyRestored || !envelope.endsWith(":")) plan.verify.push(found);
    }
  }
  if (verifyRestored) {
    for await (const row of columnRows(db, webdavCredentials)) plan.verify.push({ column: webdavCredentials, ...row });
  }
  return plan;
}

type Rewrite = { column: Column; id: string; prev: string; next: string; legacy: boolean };
type MoveRewrite = { id: string; prev: string; next: string; prevConfig: string; nextConfig: string };

/** Open what has to open and compute every new value; nothing is written when anything fails. */
function prepare(plan: Plan, firstRound: boolean): { rewrites: Rewrite[]; moves: MoveRewrite[] } {
  const failures: Failure[] = [];
  for (const { column, id, value } of plan.verify) {
    try {
      decrypt(envelopeOf(column, value));
    } catch {
      failures.push({ at: label(column), id, reason: "sealed under another key, or damaged" });
    }
  }
  const rewrites: Rewrite[] = [];
  for (const { column, id, value } of plan.work) {
    const legacy = isLegacyEnvelope(envelopeOf(column, value));
    try {
      rewrites.push({ column, id, prev: value, next: sealed(column, value), legacy });
    } catch {
      failures.push({ at: label(column), id, reason: "three-segment ciphertext (written before 2026-07-24) under another key, or damaged" });
    }
  }
  const moves: MoveRewrite[] = [];
  for (const { id, config, credentials } of plan.moves) {
    let open: Record<string, unknown> = {};
    if (credentials) {
      try {
        const parsed: unknown = JSON.parse(openIncomingSecret(credentials));
        if (!isRecord(parsed)) throw new TypeError("not a credentials object");
        open = parsed;
      } catch {
        failures.push({ at: "itsm_connections.credentialsEnc", id, reason: "does not open as a credentials object" });
        continue;
      }
    }
    const moved = moveConfigSecretsIntoCredentials(config, open)!;
    moves.push({ id, prev: credentials, next: encryptJsonCredentials(moved.credentials), prevConfig: JSON.stringify(config), nextConfig: JSON.stringify(moved.config) });
  }
  if (failures.length) throw new Error(refusal(failures, firstRound));
  return { rewrites, moves };
}

function refusal(failures: Failure[], firstRound: boolean, rotating = false) {
  const listed = failures.slice(0, LISTED_FAILURES).map(failure => `  ${failure.at} id=${failure.id}: ${failure.reason}`);
  if (failures.length > LISTED_FAILURES) listed.push(`  … and ${failures.length - LISTED_FAILURES} more`);
  if (rotating) return [
    `${failures.length} stored secret(s) do not open with either installation key. ${firstRound ? "No" : "No further"} stored secret was changed.`,
    ...listed,
    "Keep both keys installed. Check the keys and the listed credentials, then repeat the rotation.",
  ].join("\n");
  return [
    `${failures.length} stored secret(s) do not open with this installation's ENCRYPTION_KEY, so ${firstRound ? "no" : "no further"} stored secret was changed:`,
    ...listed,
    "Left as they are they would stay unreadable for good: this release does not open three-segment ciphertext, and sealing the",
    "other values now could seal them under a key the services do not use. Set ENCRYPTION_KEY to the key that sealed them, or enter",
    "these credentials again (or delete them) in the release that is still installed, then run the release migration again.",
  ].join("\n");
}

type Tally = { sealed: number; resealed: number; cleared: number; moved: number };

function tally(tallies: Map<string, Tally>, at: string): Tally {
  let entry = tallies.get(at);
  if (!entry) tallies.set(at, entry = { sealed: 0, resealed: 0, cleared: 0, moved: 0 });
  return entry;
}

function chunks<T>(items: T[]): T[][] {
  return Array.from({ length: Math.ceil(items.length / BATCH) }, (_, index) => items.slice(index * BATCH, (index + 1) * BATCH));
}

/** Rewrite in batches; a row whose value changed since it was read is left alone and counted as missed. */
async function write(db: SqlClient, prepared: ReturnType<typeof prepare>, tallies?: Map<string, Tally>): Promise<number> {
  let missed = 0;
  for (const batch of chunks(prepared.moves)) {
    const { rows } = await db.query<{ id: string }>(
      `UPDATE itsm_connections AS t SET config = u.next_config::jsonb, "credentialsEnc" = u.next
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS u(id, prev, next, prev_config, next_config)
       WHERE t.id = u.id AND t."credentialsEnc" = u.prev AND t.config = u.prev_config::jsonb RETURNING t.id`,
      [batch.map(move => move.id), batch.map(move => move.prev), batch.map(move => move.next), batch.map(move => move.prevConfig), batch.map(move => move.nextConfig)],
    );
    if (tallies) tally(tallies, ITSM_CONFIG).moved += rows.length;
    missed += batch.length - rows.length;
  }
  for (const column of ROTATION_COLUMNS) {
    const field = quote(column.column);
    let next = "u.next";
    let matches = `t.${field} = u.prev`;
    if (column.shape === "recovery") {
      next = "u.next::jsonb";
      matches = `t.${field} = u.prev::jsonb`;
    } else if (column.shape === "job") {
      // Compare only the envelope. Keep concurrent progress and never reinsert a field a terminal write removed.
      next = `jsonb_set(t.${field}, '{secrets}', to_jsonb(u.next), false)`;
      matches = `t.${field}->>'secrets' = u.prev`;
    }
    for (const batch of chunks(prepared.rewrites.filter(rewrite => rewrite.column === column))) {
      const { rows } = await db.query<{ id: string }>(
        `UPDATE ${quote(column.table)} AS t SET ${field} = ${next}
         FROM unnest($1::text[], $2::text[], $3::text[]) AS u(id, prev, next)
         WHERE t.${quote(column.id)} = u.id AND ${matches} RETURNING t.${quote(column.id)} AS id`,
        [batch.map(rewrite => rewrite.id), batch.map(rewrite => rewrite.prev), batch.map(rewrite => rewrite.next)],
      );
      missed += batch.length - rows.length;
      if (!tallies) continue;
      const done = new Set(rows.map(row => row.id));
      for (const rewrite of batch) {
        if (!done.has(rewrite.id)) continue;
        const entry = tally(tallies, label(column));
        if (rewrite.next === "") entry.cleared += 1;
        else if (rewrite.legacy) entry.resealed += 1;
        else entry.sealed += 1;
      }
    }
  }
  return missed;
}

function rotateValue(column: Column, value: string): string {
  switch (column.shape) {
    case "server-password": return resealStoredServerPassword(value);
    case "sync": return resealSyncRun(value);
    case "recovery": {
      const codes: unknown = JSON.parse(value);
      const current = JSON.stringify(resealRecoveryCodes(codes));
      return current === JSON.stringify(codes) ? value : current;
    }
    default: return resealStoredSecret(value);
  }
}

/** Rotation operates on an installed release. Even an empty envelope must authenticate before the first write. */
export async function rotateStoredSecrets(db: SqlClient, log: (line: string) => void) {
  const current = config.crypto.encryptionKeyOptional;
  const previous = config.crypto.encryptionKeyPrevious;
  if (!current?.trim() || !previous?.trim() || current === previous) {
    throw new Error("Rotation requires distinct ENCRYPTION_KEY and ENCRYPTION_KEY_PREVIOUS values.");
  }
  for (let pass = 0; pass <= ROUNDS; pass++) {
    const failures: Failure[] = [];
    const rewrites: Rewrite[] = [];
    for (const column of ROTATION_COLUMNS) {
      for await (const { id, value } of columnRows(db, column)) {
        if (column.shape === "setting" && !isSensitiveKey(id) && !id.startsWith(INSTALL_REVEAL_PREFIX)) continue;
        try {
          const next = rotateValue(column, value);
          if (next !== value) rewrites.push({ column, id, prev: value, next, legacy: false });
        } catch {
          failures.push({ at: label(column), id, reason: "sealed under another key, or damaged" });
        }
      }
    }
    if (failures.length) throw new Error(refusal(failures, pass === 0, true));
    log(`${rewrites.length} stored value(s) still require ENCRYPTION_KEY_PREVIOUS`);
    if (!rewrites.length) return;
    if (pass === ROUNDS) throw new Error("Stored secrets keep changing. Keep both keys, stop old writers and repeat the rotation.");
    const missed = await write(db, { rewrites, moves: [] });
    log(`${rewrites.length - missed} stored value(s) sealed with ENCRYPTION_KEY. Checking again.`);
  }
}

function describe(at: string, entry: Tally) {
  const parts = [
    entry.sealed && `${entry.sealed} sealed from plain text`,
    entry.resealed && `${entry.resealed} sealed again from three-segment ciphertext`,
    entry.cleared && `${entry.cleared} empty secret(s) cleared`,
    entry.moved && `${entry.moved} webhook URL or private header set(s) moved into the sealed credentials`,
  ].filter(Boolean);
  return `${at}: ${parts.join(", ")}`;
}

export type SealSummary = Record<string, Tally>;

/**
 * How many stored values the step would rewrite now, read without a key and without writing. The release migration
 * snapshots the database first when there are any, also when it has no migration to apply.
 */
export async function pendingStoredSecrets(db: SqlClient): Promise<number> {
  const plan = await scan(db);
  return plan.work.length + plan.moves.length;
}

/**
 * Run the step against `db` (its search_path names the application schema). Returns what changed, per table.column.
 * `env` holds ENCRYPTION_KEY: when there is anything to seal it must be set, never generated for this run.
 */
export async function sealStoredSecrets(
  db: SqlClient, log: (line: string) => void = () => {}, env: Readonly<Record<string, string | undefined>> = process.env,
  { verifyRestored = false } = {},
): Promise<SealSummary> {
  const tallies = new Map<string, Tally>();
  for (let round = 1; round <= ROUNDS; round += 1) {
    const plan = await scan(db, verifyRestored);
    const pending = plan.work.length + plan.moves.length;
    // A routine start can skip decryption when no rewrite is needed. A drill must prove the backup opens.
    if (pending === 0 && (!verifyRestored || !plan.verify.length)) break;
    if (!env.ENCRYPTION_KEY?.trim()) {
      if (!pending) throw new Error("ENCRYPTION_KEY is required to verify restored credentials");
      throw new Error(`ENCRYPTION_KEY is not set, and ${pending} stored secret(s) need sealing with it. Set ENCRYPTION_KEY to the key this installation's services use, then run the release migration again.`);
    }
    const prepared = prepare(plan, round === 1);
    if (pending === 0) break;
    const missed = await write(db, prepared, tallies);
    if (missed === 0) break;
    if (round === ROUNDS) {
      throw new Error(`${missed} stored secret(s) kept changing while they were sealed. Stop the services that write them, then run the release migration again.`);
    }
    log(`${missed} row(s) changed while they were sealed; reading them again`);
  }
  for (const [at, entry] of tallies) log(describe(at, entry));
  if (tallies.size === 0) log("every stored secret is already sealed");
  return Object.fromEntries(tallies);
}
