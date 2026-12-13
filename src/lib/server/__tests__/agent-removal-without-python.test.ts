// @vitest-environment node
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  guardedLinuxAgentRemoval, linuxAgentSelfRemoval, LINUX_LOCK_UNOWNED_SECONDS, LINUX_LOCK_WAIT_SECONDS, withLinuxAgentInstallLock,
} from "../agent-lifecycle-scripts";

/**
 * Removing a native vch-agent read its identity with `python3 -I -c` and took the host lock through a Python
 * flock wrapper, so a host without Python could not uninstall the Agent at all. The lock is flock(1), or an
 * atomic directory, and the identity is the SHA-256 of the control token read with sed.
 */
const sh = spawnSync("sh", ["-c", "command -v sed && command -v head"], { encoding: "utf8" });
const dir = mkdtempSync(join(tmpdir(), "vch-removal-")).replaceAll("\\", "/");
const token = "vca_server1_unified-" + "Ab0_-".repeat(9);
const identity = createHash("sha256").update(token).digest("hex");

function run(script: string) {
  const isolated = script
    .replaceAll("/run/vcontrolhub-agent-lifecycle.lock", `${dir}/lock`)
    .replaceAll("/opt/vcontrolhub-agent/install-id", `${dir}/install-id`)
    .replaceAll("/etc/vcontrolhub/agent.json", `${dir}/agent.json`);
  return spawnSync("sh", ["-c", isolated], { encoding: "utf8", timeout: 30_000 });
}

function writeConfig(json: string, stampNewer = false) {
  writeFileSync(`${dir}/agent.json`, json);
  writeFileSync(`${dir}/install-id`, "older-script-identity");
  const now = Date.now() / 1000;
  utimesSync(`${dir}/install-id`, now - (stampNewer ? -60 : 60), now - (stampNewer ? -60 : 60));
  utimesSync(`${dir}/agent.json`, now, now);
}

describe("Linux Agent removal scripts", () => {
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("never call a script interpreter on the host", () => {
    for (const script of [guardedLinuxAgentRemoval(identity, "true", true), guardedLinuxAgentRemoval(identity, "true"), linuxAgentSelfRemoval(identity, true)]) {
      expect(script).not.toMatch(/python/);
    }
    const locked = withLinuxAgentInstallLock("echo locked");
    expect(locked).toContain('exec flock "$lock" /bin/sh -c');
    expect(locked).toContain('mkdir "$lock.d"');
  });

  describe.skipIf(sh.status !== 0)("run by sh", () => {
    const pretty = JSON.stringify({ version: 2, hub: "https://hub.example", control: { token }, files: [{ token: "vcf_" + "f".repeat(64), root: "/srv", writable: true }] }, null, 2);
    const compact = JSON.stringify({ version: 2, hub: "https://hub.example", files: [{ token: "vcf_x", root: "/srv", writable: false }], control: { token } });

    it.each([["indented", pretty], ["compact", compact]])("removes the native Agent whose %s config holds the expected control token", (_, json) => {
      writeConfig(json);
      const result = run(guardedLinuxAgentRemoval(identity, "echo REMOVED", true));
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("REMOVED");
    });

    it("refuses another identity and a newer script installation", () => {
      writeConfig(pretty);
      expect(run(guardedLinuxAgentRemoval("0".repeat(64), "echo REMOVED", true))).toMatchObject({ status: 1, stdout: "" });
      writeConfig(pretty, true);
      expect(run(guardedLinuxAgentRemoval(identity, "echo REMOVED", true))).toMatchObject({ status: 1, stdout: "" });
      writeConfig(JSON.stringify({ version: 2, hub: "https://hub.example" }));
      expect(run(guardedLinuxAgentRemoval(identity, "echo REMOVED", true))).toMatchObject({ status: 1, stdout: "" });
    });

    it("removes a script Agent by its install stamp", () => {
      rmSync(`${dir}/agent.json`, { force: true });
      writeFileSync(`${dir}/install-id`, identity);
      const result = run(guardedLinuxAgentRemoval(identity, "echo REMOVED"));
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("REMOVED");
    });

    it("runs the locked script with its exit status and releases the lock", () => {
      expect(run(withLinuxAgentInstallLock("echo first; exit 3"))).toMatchObject({ status: 3, stdout: "first\n" });
      expect(run(withLinuxAgentInstallLock("echo second"))).toMatchObject({ status: 0, stdout: "second\n" });
    });

    /** The fallback a host without flock(1) takes, with shorter limits. */
    const fallback = (script: string, limits: { unowned?: number; wait?: number }) => script
      .replace("command -v flock ", "command -v vch-absent-flock ")
      .replace(`unowned_limit=${LINUX_LOCK_UNOWNED_SECONDS}`, `unowned_limit=${limits.unowned ?? LINUX_LOCK_UNOWNED_SECONDS}`)
      .replace(`wait_limit=${LINUX_LOCK_WAIT_SECONDS}`, `wait_limit=${limits.wait ?? LINUX_LOCK_WAIT_SECONDS}`);

    it("clears a fallback lock whose holder crashed before writing its pid", () => {
      rmSync(`${dir}/lock.d`, { recursive: true, force: true });
      mkdirSync(`${dir}/lock.d`);
      expect(run(fallback(withLinuxAgentInstallLock("echo locked"), { unowned: 2 }))).toMatchObject({ status: 0, stdout: "locked\n" });
      expect(existsSync(`${dir}/lock.d`)).toBe(false);
    });

    it("waits for a live holder of the fallback lock only up to its bound", () => {
      rmSync(`${dir}/lock.d`, { recursive: true, force: true });
      const held = `mkdir "${dir}/lock.d"; sleep 5 >/dev/null 2>&1 & echo $! > "${dir}/lock.d/pid"\n`;
      const result = run(held + fallback(withLinuxAgentInstallLock("echo locked"), { wait: 1 }));
      expect(result).toMatchObject({ status: 1, stdout: "" });
      expect(result.stderr).toContain("Another Agent installation or removal is in progress");
      rmSync(`${dir}/lock.d`, { recursive: true, force: true });
    });
  });
});
