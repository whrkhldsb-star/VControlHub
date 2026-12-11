/** @vitest-environment node */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getRateLimitStore } from "@/lib/rate-limit-store";

describe("Deep 4-shard Opus high audit remediation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("S1-P2-5: RateLimitStore.claimReplayNonce rejects duplicate nonces and ITSM DingTalk uses it", async () => {
		const store = getRateLimitStore();
		const key = `test-dingtalk-nonce-${Date.now()}`;
		expect(await store.claimReplayNonce(key, 60_000)).toBe(true);
		expect(await store.claimReplayNonce(key, 60_000)).toBe(false);

		const inboundSrc = await readFile(path.resolve("src/lib/itsm/service-inbound.ts"), "utf8");
		expect(inboundSrc).toContain("claimReplayNonce");
	});
});
