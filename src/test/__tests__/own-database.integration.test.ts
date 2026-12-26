// @vitest-environment node
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import { guardSourceDatabase, takeOwnDatabase, type DatabaseRun } from "../own-database";

// Exercise two independent runs against this file's own disposable database, using the same worker number.
async function workerClient(run: DatabaseRun) {
  vi.stubEnv("DATABASE_URL", process.env.DATABASE_URL);
  vi.stubEnv("TEST_DATABASE_URL", process.env.TEST_DATABASE_URL);
  try {
    await takeOwnDatabase(expect.getState().testPath, run);
    return new Client({ connectionString: process.env.DATABASE_URL });
  } finally {
    vi.unstubAllEnvs();
  }
}

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")(
  "finishing one run removes its copy and leaves the other worker's database usable",
  async ({ onTestFinished }) => {
    const first = (await guardSourceDatabase())!;
    onTestFinished(first.finish);
    const survivor = await workerClient(first.run);
    const second = (await guardSourceDatabase())!;
    let other: Client;
    try {
      other = await workerClient(second.run);
      expect(other.database).not.toBe(survivor.database);
    } finally {
      await second.finish();
    }
    await survivor.connect();
    try {
      const { rows } = await survivor.query("SELECT datname FROM pg_database WHERE datname = $1", [other.database]);
      expect(rows).toEqual([]);
    } finally {
      await survivor.end();
    }
  },
);
