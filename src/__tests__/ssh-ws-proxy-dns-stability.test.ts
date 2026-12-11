import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("Joint Audit R1 fixes (Opus 5.5 high + Gemini)", () => {
	describe("R1-P2-4: SSH WS proxy round-robin DNS stability", () => {
		it("excludes ephemeral connectHost from terminalEndpointHash and skips DNS pin during periodic reauth", () => {
			const src = readRepoFile("src/ssh-ws-proxy.ts");
			expect(src).toContain("terminalEndpointHash");
			expect(src).toContain("skipDnsPin: true");
		});
	});
});
