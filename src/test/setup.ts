import "@testing-library/jest-dom/vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, inject, vi } from "vitest";

import { clearDeploymentEnv } from "./deployment-env";
import { takeOwnDatabase } from "./own-database";
import { loadBrowserCatalog } from "@/lib/i18n/browser-translations";

// Standalone tests render any area without a router. Catalog tests start with a fresh module cache.
await Promise.all([loadBrowserCatalog("en", "whole"), loadBrowserCatalog("zh", "whole")]);

// The shell's deployment variables (a secret, the proxy hops, a time zone) changed what the code under test
// did, so a run from a shell with them exported failed where CI passed. Cleared before the test file loads.
clearDeploymentEnv();

await takeOwnDatabase(expect.getState().testPath, inject("databaseRun"));

// A condition is waited for as long as a slow machine may need: one second, the default of both libraries, is shorter
// than the pauses of a busy runner. Waiting longer costs nothing once the condition holds.
const WAIT_MS = 15_000;
const waitFor = vi.waitFor;
vi.waitFor = (callback, options) => waitFor(callback, typeof options === "number" ? options : { timeout: WAIT_MS, ...options });
let leavePage = async () => {};
if (typeof document !== "undefined") {
  const [{ cleanup, configure }, { historyStepUnderway }] = await Promise.all([import("@testing-library/react"), import("@/lib/browser-history")]);
  configure({ asyncUtilTimeout: WAIT_MS });
  // What a test rendered goes before its address is reset. A form with unsaved text takes its step in the history back
  // as it goes, and a step that landed in the next test brought back the address of this one.
  leavePage = async () => {
    cleanup();
    await waitFor(() => { if (historyStepUnderway()) throw new Error("A step in the history has not landed"); }, { interval: 1, timeout: WAIT_MS });
  };
}

// File-version blobs default to the host's real data root
// (/var/lib/vcontrolhub/file-versions). Any integration test that overwrites
// a file through the storage layer would otherwise drop test blobs next to a
// running installation's data. Read lazily by config, so setting it here,
// before the test file imports anything, is enough.
if (!process.env.FILE_VERSION_DIR) {
  process.env.FILE_VERSION_DIR = join(tmpdir(), `vch-test-file-versions-${process.pid}`);
}

// Vitest reuses worker threads across test files. A fake clock left behind by
// one file makes user-event and bcrypt await timers that never advance in the
// next file, producing order-dependent timeouts. Tests that opt into fake
// timers must not leak that global state across test boundaries.
// Same reasoning for `vi.stubGlobal`. A file that stubs `fetch` (or `File`,
// `crypto`, …) and never restores it leaves that stub installed for whichever
// unrelated file the worker picks up next, which shows up as a failure in a file
// that passes in isolation — order-dependent and painful to trace. 13 test files
// stub a global; restoring centrally is more reliable than remembering in each.
afterEach(async () => {
  vi.useRealTimers();
  await leavePage();
  vi.unstubAllGlobals();
  // Nor does the next test start with this one's address, stored preferences or cookies: a filter one test had put
  // into the address was still set in the test after it.
  if (typeof window !== "undefined" && window.location.origin !== "null") {
    window.history.replaceState(null, "", "/");
    window.localStorage.clear();
    window.sessionStorage.clear();
    for (const cookie of document.cookie.split("; ")) document.cookie = `${cookie.split("=")[0]}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  }
});

// The rows a file wrote go with its own database (own-database.ts); only the connections are left to close.
afterAll(async () => {
  const opened = globalThis as { __appPrisma__?: { $disconnect(): Promise<void> }; __vcontrolhubLockPools?: Record<string, { end(): Promise<void> }> };
  await Promise.all(Object.values(opened.__vcontrolhubLockPools ?? {}).map((pool) => pool.end()));
  delete opened.__vcontrolhubLockPools;
  await opened.__appPrisma__?.$disconnect();
});
