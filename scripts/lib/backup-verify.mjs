/** Whether a backup could be restored into this installation. */
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { extractDatabaseMember, inspectArchive } from "./backup-archive.mjs";
import { applicationSchema, runtimeOs } from "./backup-common.mjs";
import { restoreDumpChecks, triggerFunctions } from "./dump-filter.mjs";

const discard = () => new Writable({ write(_chunk, _encoding, done) { done(); } });

/** Read a gzipped dump through the restore's checks, for the schema and migrations of the installation in appDir. */
export async function verifyDatabaseDump(file, { appDir, env, signal }) {
  const checks = restoreDumpChecks(applicationSchema(env), await triggerFunctions(path.join(appDir, "prisma", "migrations")));
  await pipeline(createReadStream(file), createGunzip(), ...checks, discard(), { signal });
}

/** @param {string} type @param {string} archive @param {{ signal?: AbortSignal, appDir?: string, env?: Record<string, string | undefined> }} [options] */
export async function verifyBackupPayload(type, archive, { signal: lease, appDir = process.env.APP_DIR?.trim() || process.cwd(), env = process.env } = {}) {
  const timeout = AbortSignal.timeout(600_000);
  const signal = lease ? AbortSignal.any([lease, timeout]) : timeout;
  signal.throwIfAborted();
  if (type === "DATABASE") return verifyDatabaseDump(archive, { appDir, env, signal });
  // tar can stop at its end-of-archive marker before reading the gzip trailer.
  await pipeline(createReadStream(archive), createGunzip(), discard(), { signal });
  const { databaseMember } = await inspectArchive(archive, signal);
  if (type === "FILES") {
    if (databaseMember) throw new Error("FILES archive contains a FULL database member");
    return;
  }
  if (type !== "FULL" || !databaseMember) throw new Error("Expected FULL archive with database.sql.gz");
  const staging = await fs.mkdtemp(path.join(runtimeOs().tmpdir(), "vch-drill-"));
  try {
    await verifyDatabaseDump(await extractDatabaseMember(archive, staging, databaseMember, signal), { appDir, env, signal });
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
