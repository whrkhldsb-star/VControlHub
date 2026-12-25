import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIsolatedE2eAccount } from "./helpers/isolated-account";

export default async function globalSetup() {
  if (process.env.E2E_ISOLATED_ACCOUNT !== "1") return;
  // Scans enumerate every node. Keep this fixture outside the seeded
  // customer's tree so that the same upload cannot be indexed twice.
  const storage = await mkdtemp(join(tmpdir(), "vch-e2e-node-"));
  const cleanup = () => rm(storage, { recursive: true, force: true });
  try {
    // Playwright runs a standalone globalTeardown even if setup failed.
    // Register database cleanup only once the fixture transaction committed.
    const removeAccount = await createIsolatedE2eAccount(storage);
    return async () => {
      try {
        await removeAccount();
      } finally {
        await cleanup();
      }
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
