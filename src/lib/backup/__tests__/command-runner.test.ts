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

  it("fails with the reason the program gave, and what it printed before that after it", async () => {
    const run = (code: string) => runBackupCommand(["-e", code], { cwd: ".", env: process.env }).then(() => "", (error: Error) => error.message);
    expect(await run("console.error('[backup] a file changed\\n[backup] pg_dump not found. Install it.\\nSee the guide.'); process.exit(1)"))
      .toBe("pg_dump not found. Install it.\nSee the guide.\n[backup] a file changed");
    expect(await run("console.error('out of memory'); process.exit(134)")).toBe("out of memory");
    expect(await run("process.exit(3)")).toContain("Command failed");
  });

  it("ends a backup that runs longer than allowed, or whose lease is lost", async () => {
    const forever = ["-e", "setInterval(() => {}, 1000)"];
    limit.ms = 1;
    await expect(runBackupCommand(forever, { cwd: ".", env: process.env })).rejects.toThrow("backend.stored.backupTimeout");
    limit.ms = 600_000;
    const lease = new AbortController();
    const running = runBackupCommand(forever, { cwd: ".", env: process.env, signal: lease.signal });
    lease.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
  });
});
