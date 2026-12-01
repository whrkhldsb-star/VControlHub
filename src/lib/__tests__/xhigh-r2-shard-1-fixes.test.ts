// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTING_VALUE_SCHEMAS } from "@/lib/settings/schema";
import { isValidEmail } from "@/app/settings/field-schema-core";
import { getClientIp } from "@/lib/rate-limit";
import { getRateLimitStore } from "@/lib/rate-limit-store";
import { createLogger } from "@/lib/logging";

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("shard 1 boundary regressions", () => {
  it("redacts every credential in the emitted message, exception and structured context", () => {
    const out = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      createLogger("fixture").error("connection failed: Bearer fixture-first; Bearer fixture-second",
        new Error("token=fixture-third, token=fixture-fourth"), { endpoint: "rediss://user:fixture-fifth@host" });
      const line = JSON.parse(out.mock.calls[0]![0]);
      expect(line.message).toBe("connection failed: [REDACTED]; [REDACTED]");
      expect(line.error.message).toBe("[REDACTED], [REDACTED]");
      expect(line.context.endpoint).toBe("[REDACTED]");
      expect(JSON.stringify(line)).not.toContain("fixture-");
    } finally { out.mockRestore(); }
  });

  it("never promotes an earlier forwarded address when the selected hop is malformed", () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "2");
    const from = (chain: string) => getClientIp(new Request("http://localhost", { headers: { "x-forwarded-for": chain } }));
    for (const invalid of ["", "not-an-ip", "[2001:db8::1]junk", "192.0.2.1:invalid"]) {
      expect(from(`192.0.2.10,${invalid},192.0.2.20`)).toBe("unknown");
    }
    expect(from("192.0.2.10,192.0.2.11,unknown")).toBe("192.0.2.11");
  });

  it("checks the same sender and recipient boundaries in the form and import schema", () => {
    for (const [value, valid] of [["Operations <alerts@example.com>", true], ["local@example.", false],
      ["local@.com", false], ["a@b.c\u2028x", false], ["x".repeat(100_000), false]] as const) {
      expect(isValidEmail(value)).toBe(valid);
      for (const key of ["smtp.from", "smtp.alertRecipients"] as const) {
        expect(SETTING_VALUE_SCHEMAS[key]!.safeParse(value).success).toBe(valid);
      }
    }
  });

  it("retains every live replay marker at capacity, then admits a new nonce when a slot expires", async () => {
    vi.stubEnv("REDIS_URL", "");
    vi.useFakeTimers();
    const store = getRateLimitStore();
    for (let i = 0; i < 50_000; i++) {
      if (!await store.claimReplayNonce(`fixture-${i}`, i === 1 ? 100 : 60_000)) throw new Error("unexpected refusal");
    }
    expect(await store.claimReplayNonce("fixture-0", 60_000)).toBe(false);
    expect(await store.claimReplayNonce("new", 60_000)).toBe(false);
    vi.advanceTimersByTime(101);
    expect(await store.claimReplayNonce("new", 60_000)).toBe(true);
    expect(await store.claimReplayNonce("fixture-0", 60_000)).toBe(false);
  });
});
