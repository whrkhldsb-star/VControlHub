import { beforeEach, describe, expect, it, vi } from "vitest";
import { __clearDingTalkReplayCacheForTest } from "@/lib/itsm/service-inbound";
import { collectHostedActionServerIds } from "@/lib/ai/hosted-snapshot";
import { sanitizeStoredActionResult } from "@/lib/ai/hosted-outcome";

describe("Round 3B: Tri-model adversarial fixes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __clearDingTalkReplayCacheForTest();
  });

  it("P2 #2: extracts list_servers IDs from stored results and strips revoked servers", () => {
    const rawResult = JSON.stringify({
      servers: [
        { id: "srv-a", name: "Alpha", host: "10.0.0.1", port: 22, username: "ops" },
        { id: "srv-b", name: "Beta", host: "10.0.0.2", port: 22, username: "ops" },
      ],
    });
    const ids = collectHostedActionServerIds({ serverId: null, params: "{}", result: rawResult });
    expect(ids).toEqual(["srv-a", "srv-b"]);

    const partial = JSON.parse(sanitizeStoredActionResult(rawResult, new Set(["srv-a"]))!);
    expect(partial.redacted).toBe(true);
    expect(partial.servers).toEqual([
      { id: "srv-a", name: "Alpha", host: "10.0.0.1", port: 22, username: "ops" },
    ]);

    const none = JSON.parse(sanitizeStoredActionResult(rawResult, new Set())!);
    expect(none.redacted).toBe(true);
    expect(none.servers).toBeUndefined();
  });
});
