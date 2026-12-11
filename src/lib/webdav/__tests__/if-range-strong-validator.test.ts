import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("Joint Audit R1 fixes (Opus 5.5 high + Gemini)", () => {
	describe("R1-P2-2: WebDAV If-Range strong-validator guard", () => {
		it("marks SFTP representations non-strong for Range and gates If-Range in handleWebDavGetHead", () => {
			const rep = readRepoFile("src/lib/webdav/representation.ts");
			expect(rep).toContain("strongForRange: false");
			const handler = readRepoFile("src/lib/webdav/handler.ts");
			expect(handler).toContain("strongForRange !== false");
		});
	});
});
