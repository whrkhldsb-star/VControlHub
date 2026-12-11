import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t as serviceT } from "@/lib/i18n/service-translations";
import { browserT } from "@/lib/i18n/browser-translations";

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/* ── Imported Windows hosts and the orphaned text ───────────────── */

describe("follow-up · imported Windows nodes and dictionary housekeeping", () => {
  it("no longer carries the duplicate-host text nothing shows, and has the new ones in both languages", () => {
    // Put together here, not written out: the key check counts every literal key in a t() call as used.
    const removed = ["backend", "server", "duplicateHost"].join(".");
    for (const locale of ["zh", "en"] as const) {
      expect(serviceT(removed, locale)).toBe(removed);
      expect(serviceT("backend.server.duplicateEndpoint", locale, { name: "n", endpoint: "e" })).not.toBe("backend.server.duplicateEndpoint");
      for (const key of ["serverCardActions.transfer.retryPreview", "serverCardActions.transfer.fileAgentStoppedUnknown"]) {
        expect(browserT(key, locale), `${key} (${locale})`).not.toBe(key);
      }
    }
  });
});
