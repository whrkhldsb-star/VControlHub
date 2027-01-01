// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeRoots, roots, runUpgrade } from "./upgrade-fixture";

afterEach(removeRoots);

async function upgrade(scenario: string) {
  const root = await mkdtemp(path.join(tmpdir(), "vch-relay-"));
  roots.push(root);
  const dir = path.join(root, "aria2");
  await mkdir(dir);
  await chmod(dir, scenario === "shared" ? 0o755 : 0o700);
  const runtime = path.join(root, "runtime");
  const configured = scenario === "inside" ? "$APP_DIR/storage" : dir;
  await writeFile(runtime, `ARIA2_MANAGED_EXTERNALLY=${scenario === "unmanaged" ? 0 : 1}\nARIA2_RPC_DIR="${configured}"\n`, { mode: 0o600 });
  // A real process owns the private directory. Its argv identifies the live config.
  const liveDir = scenario === "mismatch" ? root : dir;
  const daemon = spawn("bash", ["-c", "read -r", "--", `--conf-path=${liveDir}/aria2.unit.conf`]);
  try {
    await once(daemon, "spawn");
    return await runUpgrade("", {
      DATABASE_URL: "", RUNTIME_ENV_FILE: runtime, RELAY_PID: String(daemon.pid), RELAY_STATE: scenario === "inactive" ? "inactive" : "active",
      UPGRADE_KEEP_ARIA2: scenario === "default" ? "0" : "1", FAIL: scenario,
    });
  } finally {
    daemon.stdin.end();
    await once(daemon, "close");
  }
}

describe.skipIf(process.platform !== "linux")("external aria2 during a live upgrade", () => {
  it.each(["success", "health", "relay"])("keeps the relay out of every stop and start on %s", async scenario => {
    const run = await upgrade(scenario);
    expect(run.code === 0, run.text).toBe(scenario === "success");
    expect(run.log).toContain("systemctl stop vcontrolhub-next.service");
    expect(run.log).not.toMatch(/systemctl (?:stop|start).*aria2\.service/);
    expect((await readFile(path.join(run.app, "dist/server.js"), "utf8")).trim()).toBe(scenario === "success" ? "candidate" : "old");
    if (scenario === "relay") expect(run.text).toContain("lost the running");
  });

  it.each(["inactive", "inside", "shared", "unmanaged", "mismatch"])("refuses an unsafe request before stopping services (%s)", async scenario => {
    const run = await upgrade(scenario);
    expect(run.code).not.toBe(0);
    expect(run.text).toContain("UPGRADE_KEEP_ARIA2 requires");
    expect(run.log).not.toContain("systemctl stop");
  });

  it("restarts an active relay on a normal upgrade", async () => {
    const run = await upgrade("default");
    expect(run.code, run.text).toBe(0);
    expect(run.log).toMatch(/systemctl stop .*vcontrolhub-aria2\.service/);
    expect(run.log).toContain("systemctl start vcontrolhub-aria2.service");
  });
});
