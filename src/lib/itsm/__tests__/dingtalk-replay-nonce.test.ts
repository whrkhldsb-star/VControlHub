/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getRateLimitStore } from "@/lib/rate-limit/store";

describe("replay nonces", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("S1-P2-5: RateLimitStore.claimReplayNonce rejects duplicate nonces", async () => {
    const store = getRateLimitStore();
    const key = `test-dingtalk-nonce-${Date.now()}`;
    expect(await store.claimReplayNonce(key, 60_000)).toBe(true);
    expect(await store.claimReplayNonce(key, 60_000)).toBe(false);
  });
});
