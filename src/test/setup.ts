import "@testing-library/jest-dom/vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, vi } from "vitest";

import { clearDeploymentEnv } from "./deployment-env";
import { loadBrowserCatalog } from "@/lib/i18n/browser-translations";

// Standalone component and formatter tests have no root layout to await these resources.
await Promise.all([loadBrowserCatalog("en"), loadBrowserCatalog("zh")]);

// The shell's deployment variables (a secret, the proxy hops, a time zone) changed what the code under test
// did, so a run from a shell with them exported failed where CI passed. Cleared before the test file loads.
clearDeploymentEnv();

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
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
