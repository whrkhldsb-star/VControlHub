import { beforeEach, describe, expect, it, vi } from "vitest";
import { __clearDingTalkReplayCacheForTest, __testDingTalkReplay } from "@/lib/itsm/service-inbound";

describe("Round 3B: Tri-model adversarial fixes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __clearDingTalkReplayCacheForTest();
  });

  it("P1 #2: DingTalk replay TTL covers +5m ahead clocks and fails closed when shared store throws", async () => {
    const rateLimitStoreMod = await import("@/lib/rate-limit-store");
    const capturedTtls: number[] = [];
    const okSpy = vi.spyOn(rateLimitStoreMod, "getRateLimitStore").mockReturnValue({
      claimReplayNonce: vi.fn(async (_key: string, ttlMs: number) => {
        capturedTtls.push(ttlMs);
        return true;
      }),
    } as unknown as ReturnType<typeof rateLimitStoreMod.getRateLimitStore>);

    const now = Date.now();
    const aheadTs = String(now + 5 * 60_000);
    const okRes = await __testDingTalkReplay.claim("conn-ahead", new Headers({ timestamp: aheadTs, sign: "sig-ahead" }));
    expect(okRes).toEqual({ ok: true });
    expect(capturedTtls[0]).toBeGreaterThanOrEqual(10 * 60_000);
    okSpy.mockRestore();

    // Shared store outage must fail closed (never silently degrade to per-pod memory).
    const failSpy = vi.spyOn(rateLimitStoreMod, "getRateLimitStore").mockReturnValue({
      claimReplayNonce: vi.fn(async () => {
        throw new Error("redis connection lost");
      }),
    } as unknown as ReturnType<typeof rateLimitStoreMod.getRateLimitStore>);
    const failRes = await __testDingTalkReplay.claim("conn-outage", new Headers({ timestamp: String(now), sign: "sig-outage" }));
    expect(failRes.ok).toBe(false);
    failSpy.mockRestore();
  });
});
