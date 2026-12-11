// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("R10 Part A & Part B regression tests", () => {
	// ── B-P2-6: sftp-ops maps FileOperationUncertainError explicitly ───────
	describe("B-P2-6 — sftp-ops surfaces FileOperationUncertainError", () => {
		it("returns FILE_OPERATION_UNCERTAIN with error.message instead of generic 502", () => {
			const src = readText("src/app/api/storage/sftp-ops/route.ts");
			expect(src).toContain("if (error instanceof FileOperationUncertainError)");
			expect(src).toContain('code: "FILE_OPERATION_UNCERTAIN"');
		});
	});
});
