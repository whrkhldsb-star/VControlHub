// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("R10 Part A & Part B regression tests", () => {
	// ── A-P2-2: revokeSessionToken touches User row for Serializable retry ─
	describe("A-P2-2 — revokeSessionToken writes a tuple update on User", () => {
		it("updates User row in place so SERIALIZABLE FOR UPDATE OF u conflicts with 40001", () => {
			const src = readText("src/lib/auth/session.ts");
			expect(src).toContain('UPDATE "User" SET "updatedAt" = "updatedAt" WHERE id = ${userId} RETURNING id');
		});
	});
});
