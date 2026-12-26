/**
 * Runs once in the Vitest main process, before any worker thread starts.
 *
 * The prebuilt bcrypt addon registers itself from a static initializer, which
 * runs once per process, and Node keeps that registration only while some
 * thread holds the addon. When the last worker that loaded it exits, the
 * registration is dropped but the shared object stays mapped (libstdc++, which
 * it brought in, has bound two symbols to it), so the initializer never runs
 * again and every later worker that imports bcrypt fails with
 * "Module did not self-register". Whether that happened depended on the order
 * the test files ran in: a run with a warm Vitest cache failed eight files
 * that passed on a cold one.
 *
 * Holding the addon here for the whole run keeps it registered.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { guardSourceDatabase, type DatabaseRun } from "./own-database";

declare module "vitest" {
  interface ProvidedContext {
    databaseRun: DatabaseRun | undefined;
  }
}

/** The run's own temporary folder: what the tests leave in it goes when the run ends. */
async function takeOwnTemporaryFolder(): Promise<() => Promise<void>> {
  const folder = await mkdtemp(join(tmpdir(), "vitest-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = folder;
  // Windows keeps a file that a program still holds. That is no failure of the tests.
  return () => rm(folder, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  createRequire(import.meta.url)("bcrypt");
  const removeFolder = await takeOwnTemporaryFolder();
  const database = await guardSourceDatabase();
  project.provide("databaseRun", database?.run);
  return async () => {
    await removeFolder();
    await database?.finish();
  };
}
