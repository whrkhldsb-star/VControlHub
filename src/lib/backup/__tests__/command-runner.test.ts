import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runBackupCommand } from "../command-runner";

const limit = vi.hoisted(() => ({ ms: 600_000 }));
vi.mock("@/lib/config/env", () => ({ config: { backup: { get commandTimeoutMs() { return limit.ms; } } } }));

describe("running the backup program", () => {
	it("starts it with this Node, in the folder and environment of the installation", async () => {
		const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "vch-run-backup-")));
		const code = "require('node:fs').writeFileSync('seen.json', JSON.stringify([process.execPath, process.env.APP_DIR]))";
		await runBackupCommand(["-e", code], { cwd, env: { ...process.env, APP_DIR: cwd } });
		expect(JSON.parse(await readFile(path.join(cwd, "seen.json"), "utf8"))).toEqual([process.execPath, cwd]);
	});

	it("fails with what the program printed", async () => {
		await expect(runBackupCommand(["-e", "console.error('archive damaged'); process.exit(2)"], { cwd: ".", env: process.env })).rejects.toThrow("archive damaged");
	});

	it("ends a backup that runs longer than allowed, or whose lease is lost", async () => {
		const forever = ["-e", "setInterval(() => {}, 1000)"];
		limit.ms = 50;
		await expect(runBackupCommand(forever, { cwd: ".", env: process.env })).rejects.toMatchObject({ killed: true });
		limit.ms = 600_000;
		const lease = new AbortController();
		const running = runBackupCommand(forever, { cwd: ".", env: process.env, signal: lease.signal });
		lease.abort();
		await expect(running).rejects.toMatchObject({ name: "AbortError" });
	});
});
