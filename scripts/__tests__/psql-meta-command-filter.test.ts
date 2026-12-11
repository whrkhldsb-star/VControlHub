import { beforeEach, describe, expect, it, vi } from "vitest";
import { rejectPsqlMetaCommands } from "../lib/backup-common.mjs";

describe("Deep 4-shard Opus high audit remediation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("S1-P1-1: rejectPsqlMetaCommands blocks COPY comment/CTE spoof, standard_conforming_strings=off, and trailing EOF meta-commands before yielding", async () => {
		const collect = async (chunks: string[]) => {
			const emitted: string[] = [];
			for await (const out of rejectPsqlMetaCommands(chunks.map((c) => Buffer.from(c, "utf8")))) {
				emitted.push(out.toString("utf8"));
			}
			return emitted.join("");
		};

		// Bypass A: crafted COPY line with trailing `-- FROM stdin;` or subquery must NOT enter COPY mode
		await expect(
			collect(["COPY (SELECT 1) TO STDOUT; -- FROM stdin;\n\\! id\n"]),
		).rejects.toThrow(/meta-command/i);
		await expect(
			collect(["COPY (SELECT 1) TO STDOUT; WITH stdin AS (SELECT 1) SELECT * FROM stdin;\n\\! id\n"]),
		).rejects.toThrow(/meta-command/i);

		// Bypass B: standard_conforming_strings = off (SET or set_config) must be refused
		await expect(
			collect(["SET standard_conforming_strings = off;\nSELECT 'a\\'' \\! id;\n"]),
		).rejects.toThrow(/standard_conforming_strings/i);
		await expect(
			collect(["SELECT pg_catalog.set_config('standard_conforming_strings', 'off', false);\n"]),
		).rejects.toThrow(/standard_conforming_strings/i);

		// Ordering bug: an unterminated trailing `\! id` without newline must throw BEFORE being yielded
		const emittedBeforeThrow: string[] = [];
		await expect(
			(async () => {
				for await (const out of rejectPsqlMetaCommands([
					Buffer.from("SELECT 1;\n", "utf8"),
					Buffer.from("\\! whoami", "utf8"),
				])) {
					emittedBeforeThrow.push(out.toString("utf8"));
				}
			})(),
		).rejects.toThrow(/meta-command/i);
		expect(emittedBeforeThrow.join("")).toBe("SELECT 1;\n");

		// Legitimate pg_dump output with standard_conforming_strings=on and real COPY data still passes
		const validDump = [
			"SET standard_conforming_strings = on;\n",
			"SELECT pg_catalog.set_config('standard_conforming_strings', 'on', false);\n",
			"COPY public.users (id, bio) FROM stdin;\n",
			"1\t\\! literal data in copy block\n",
			"\\.\n",
			"-- PostgreSQL database dump complete\n",
		];
		expect(await collect(validDump)).toBe(validDump.join(""));
	});
});
