// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const bootstrap = path.resolve(__dirname, "../bootstrap.sh");

describe.skipIf(process.platform === "win32")("deploy/bootstrap.sh", () => {
  it("parses in bash", () => {
    const result = spawnSync("bash", ["-n", bootstrap], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([0, 23])("isolates cleanup of a fetched upgrade driver exiting with %i", async (exitCode) => {
    const app = await mkdtemp(path.join(tmpdir(), "vch-bootstrap-"));
    const scratch = path.join(app, "temporary drivers");
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", app, "-c", "user.name=test", "-c", "user.email=test@example.org", ...args], { encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      await mkdir(path.join(app, "deploy"));
      await mkdir(path.join(scratch, "sibling"), { recursive: true });
      await writeFile(path.join(app, "deploy/upgrade.sh"), "exit 99\n", { mode: 0o755 });

      git("add", "deploy");
      git("commit", "-qm", "installed driver");
      git("branch", "installed");
      await writeFile(path.join(app, "deploy/upgrade.sh"), 'echo "$0"\ntest "$UPGRADE_COMMIT" = "$EXPECTED_SHA" && test "$UPGRADE_REF" = "$EXPECTED_SHA" || exit 97\ntest "$UPGRADE_KEEP_ARIA2" = 1 || exit 98\nexit "$1"\n', { mode: 0o755 });
      git("commit", "-qam", "target driver");
      const sha = git("rev-parse", "HEAD");
      git("checkout", "-q", "installed");
      git("remote", "add", "origin", app);
      const harness = `
        id() { echo 0; }
        fetched_dir="$TMPDIR/sibling"
        trap 'echo "$fetched_dir" > "$APP_DIR/outer-cleanup"' EXIT
        source "$1" "$2"
      `;
      const result = spawnSync("bash", ["-c", harness, "bash", bootstrap, String(exitCode)], {
        encoding: "utf8",
        env: { EXPECTED_SHA: sha, BRANCH: "main", NODE_ENV: "test", PATH: process.env.PATH, APP_DIR: app, TMPDIR: scratch, VCONTROLHUB_ACTION: "update", UPGRADE_KEEP_ARIA2: "1" },
      });

      expect(result.status, result.stderr).toBe(exitCode);
      expect(result.stderr).not.toContain("unbound variable");
      expect(result.stdout).toContain(scratch + path.sep);
      expect(await readdir(scratch)).toEqual(["sibling"]);
      expect((await readFile(path.join(app, "outer-cleanup"), "utf8")).trim()).toBe(path.join(scratch, "sibling"));
    } finally {
      await rm(app, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() !== 0)("rejects a nonexistent APP_DIR under a sticky world-writable parent", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "vch-bootstrap-sticky-"));
    try {
      const stickyParent = path.join(root, "shared");
      await mkdir(stickyParent, { mode: 0o1777 });
      execFileSync("chmod", ["1777", stickyParent]);
      const script = await readFile(bootstrap, "utf8");
      const fnStart = script.indexOf("require_maintenance_path()");
      const fnEnd = script.indexOf("\n}\n", fnStart) + 3;
      const fnBody = script.slice(fnStart, fnEnd);
      const checkPath = (target: string) =>
        spawnSync("bash", ["-c", `set -euo pipefail\nfail() { echo "$*" >&2; exit 1; }\n${fnBody}\nrequire_maintenance_path "$1"`, "--", target], {
          encoding: "utf8",
        });

      const missingUnderSticky = checkPath(path.join(stickyParent, "new-app"));
      expect(missingUnderSticky.status).toBe(1);
      expect(missingUnderSticky.stderr).toContain("root-controlled path");

      const existingProtected = path.join(stickyParent, "existing-app");
      await mkdir(existingProtected, { mode: 0o755 });
      execFileSync("chmod", ["0755", existingProtected]);
      const ok = checkPath(existingProtected);
      expect(ok.status, ok.stderr).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
