#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyBackupPayload } from "./lib/backup-verify.mjs";
import { rehearseRestore } from "./lib/restore-drill.mjs";

const [type, file, checksum] = process.argv.slice(2);
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stop = new AbortController();
for (const name of ["SIGINT", "SIGTERM"]) {
  process.on(name, () => stop.abort(new Error("Drill interrupted by " + name)));
}
try {
  if (!["DATABASE", "FULL"].includes(type) || !file || !/^[a-f0-9]{64}$/.test(checksum ?? "")) {
    throw new Error("Usage: node scripts/restore-drill.mjs <DATABASE|FULL> <archive> <recorded-sha256>");
  }
  const archive = path.resolve(file);
  await verifyBackupPayload(type, archive, { appDir, signal: stop.signal });
  const counts = await rehearseRestore({ type, archive, appDir, checksum, signal: stop.signal });
  console.log(JSON.stringify({ restored: true, migrated: true, counts }));
} catch (error) {
  console.error("[restore-drill]", error.message);
  process.exitCode = 1;
}
