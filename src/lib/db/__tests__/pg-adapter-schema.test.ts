// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseDatabaseSchema } from "@/lib/db/pg-adapter";

const root = process.cwd();
const readText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("W6 — Shard 6 & Backup/Deploy/Prisma/TimeZone audit fixes", () => {
	it("P1-3: pg-adapter parses schema from DATABASE_URL and is used by db + recovery CLIs", () => {
		expect(parseDatabaseSchema("postgresql://u:p@localhost:5432/db?schema=hub_private")).toBe("hub_private");
		expect(parseDatabaseSchema("postgresql://u:p@localhost:5432/db")).toBe("public");
		for (const file of [
			"src/lib/db/index.ts",
			"scripts/reset-password.ts",
			"scripts/reset-2fa.ts",
			"prisma/migrate-encrypt-ssh-keys.ts",
		]) {
			expect(readText(file), file).toContain("createPrismaPgAdapter");
		}
	});
});
