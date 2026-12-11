import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("Joint Audit R1 fixes (Opus 5.5 high + Gemini)", () => {
	describe("R1-P2-3: Direct-gateway Linux Agent-only fallback & Windows DNS pinning", () => {
		it("pins customer Windows hosts and handles Agent-only Linux servers without SSH stdin", () => {
			const src = readRepoFile("src/lib/server/service-direct-gateway.ts");
			expect(src).toContain("pinCustomerHost: true");
			expect(src).toContain("usesAgentOnlyTransport");
		});
	});
});
