// @vitest-environment node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `deploy/verify-assets.sh` checks the shell entrypoints parse, every systemd unit renders and passes
 * `systemd-analyze verify`, and the Compose file is valid. The Linux test job runs it from here: a unit template
 * systemd refuses would stop every upgrade.
 */
const hasSystemdAnalyze =
  process.platform === "linux" && spawnSync("systemd-analyze", ["--version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasSystemdAnalyze)("deployment assets", () => {
  it("pass the deployment asset check", () => {
    const result = spawnSync("bash", [path.join(process.cwd(), "deploy", "verify-assets.sh")], {
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("deploy-assets-ok");
  }, 130_000);
});
