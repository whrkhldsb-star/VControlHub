// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "bash";
const bootstrap = path.resolve("deploy/bootstrap.sh").replaceAll("\\", "/");

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", ...args],
    { encoding: "utf8" }).trim();
}

describe("the Linux lifecycle menu's Git revisions", () => {
  let root: string;
  let origin: string;
  let first: string;
  let stable: string;
  let main: string;
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "vch-release-selection-"));
    origin = path.join(root, "origin");
    await mkdir(path.join(origin, "deploy"), { recursive: true });
    git(origin, "init", "-q", "-b", "main");
    await writeFile(path.join(origin, ".gitattributes"), "* text eol=lf\n");
    await writeFile(path.join(origin, "deploy/install.sh"), '#!/bin/bash\necho "installed $(git -C "$APP_DIR" rev-parse HEAD)"\n', { mode: 0o755 });
    await writeFile(path.join(origin, "deploy/upgrade.sh"), [
      "#!/bin/bash", 'echo "driver $(cat "$(dirname "$0")/version") $UPGRADE_COMMIT $UPGRADE_REF"', 'exit "${DRIVER_STATUS:-0}"',
    ].join("\n") + "\n", { mode: 0o755 });
    const commit = async (version: string) => {
      await writeFile(path.join(origin, "package.json"), JSON.stringify({ version }));
      await writeFile(path.join(origin, "deploy/version"), version);
      git(origin, "add", ".");
      git(origin, "update-index", "--chmod=+x", "deploy/install.sh", "deploy/upgrade.sh");
      git(origin, "commit", "-qm", version);
      return git(origin, "rev-parse", "HEAD");
    };
    first = await commit("1.9.0");
    git(origin, "tag", "v1.9.0");
    await commit("1.10.0");
    git(origin, "branch", "candidate");
    git(origin, "commit", "--allow-empty", "-qm", "final changes for 1.10.0");
    stable = git(origin, "rev-parse", "HEAD");
    git(origin, "tag", "-a", "v1.10.0", "-m", "release");
    git(origin, "commit", "--allow-empty", "-qm", "after 1.10.0");
    git(origin, "branch", "ahead");
    main = await commit("1.11.0");
    git(origin, "tag", "v1.11.0-rc.1");
    git(origin, "tag", "v1.11.0+build");
    git(origin, "branch", "v1.10.0");
    git(root, "clone", "-q", "--no-tags", pathToFileURL(origin).href, "no-tags");
  });
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true, maxRetries: 3 }); });

  function run(action: "install" | "update", app: string, env: Record<string, string> = {}) {
    const result = spawnSync(bash, ["-c", 'id() { echo 0; }\nexport APP_DIR="$PWD/$2"\nsource "$1"', "--", bootstrap, app], {
      cwd: root,
      env: {
        ...process.env, REPO_URL: pathToFileURL(origin).href, BRANCH: "", UPGRADE_REF: "", UPGRADE_COMMIT: "",
        SKIP_PULL: "0", SKIP_BUILD: "0", VCONTROLHUB_ACTION: action, VCONTROLHUB_ASSUME_DEFAULTS: "1", ...env,
      },
      encoding: "utf8",
    });
    return { status: result.status, text: result.stdout + result.stderr };
  }

  it("installs the highest stable tag even with newer prereleases and a same-named branch", () => {
    const installed = run("install", "stable");
    expect(installed.status, installed.text).toBe(0);
    expect(installed.text).toContain("installed " + stable);
    const current = run("update", "stable");
    expect(current.status, current.text).toBe(0);
    expect(current.text).toContain("Version 1.10.0 is installed already");
    expect(current.text).not.toContain("driver ");
    const downgrade = run("update", "stable", { UPGRADE_REF: "v1.9.0" });
    expect(downgrade.status).toBe(1);
    expect(downgrade.text).toContain("must fast-forward");
    expect(git(path.join(root, "stable"), "rev-parse", "HEAD")).toBe(stable);
  });

  it("upgrades a shallow pre-release checkout carrying the same package version as the final annotated tag", () => {
    const installed = run("install", "candidate-app", { UPGRADE_REF: "candidate" });
    expect(installed.status, installed.text).toBe(0);
    const result = run("update", "candidate-app");
    expect(result.status, result.text).toBe(0);
    expect(result.text).toContain(["driver 1.10.0", stable, stable].join(" "));
  });

  it.each(["ahead", "main"])("keeps an installed %s checkout ahead of the tag", branch => {
    const app = `installed-${branch}`;
    git(root, "clone", "-q", "--branch", branch, pathToFileURL(origin).href, app);
    const result = run("update", app);
    expect(result.status, result.text).toBe(0);
    expect(result.text).toContain("nothing to do");
    expect(result.text).not.toContain("driver ");
  });

  it("pins the update driver to the selected tag and leaves a shallow install intact on failure", () => {
    const installed = run("install", "pinned", { UPGRADE_REF: "v1.9.0", BRANCH: "main" });
    expect(installed.status, installed.text).toBe(0);
    expect(installed.text).toContain("installed " + first);
    const failed = run("update", "pinned", { DRIVER_STATUS: "23" });
    expect(failed.status, failed.text).toBe(23);
    expect(failed.text).toContain(["driver 1.10.0", stable, stable].join(" "));
    const unreleased = run("update", "pinned", { UPGRADE_REF: "main" });
    expect(unreleased.status, unreleased.text).toBe(0);
    expect(unreleased.text).toContain(["driver 1.11.0", main, main].join(" "));
    expect(unreleased.text).toContain("unreleased commits");
    expect(git(path.join(root, "pinned"), "rev-parse", "HEAD")).toBe(first);
  });

  it("stops before cloning or updating a tagless repository unless a branch is explicitly requested", () => {
    const repo = { REPO_URL: pathToFileURL(path.join(root, "no-tags")).href };
    const missing = run("install", "fork", repo);
    expect(missing.status).toBe(1);
    expect(missing.text).toContain("No published release tag");
    expect(existsSync(path.join(root, "fork"))).toBe(false);
    const installed = run("install", "fork", { ...repo, BRANCH: "main" });
    expect(installed.status, installed.text).toBe(0);
    expect(installed.text).toContain("installed " + main);
    const update = run("update", "fork");
    expect(update.status).toBe(1);
    expect(update.text).toContain("No published release tag");
    expect(update.text).not.toContain("driver ");
  });

  it("refuses a diverged checkout even when the package versions match", () => {
    git(root, "clone", "-q", "--branch", "candidate", pathToFileURL(origin).href, "diverged");
    git(path.join(root, "diverged"), "commit", "--allow-empty", "-qm", "local work");
    const result = run("update", "diverged");
    expect(result.status).toBe(1);
    expect(result.text).toContain("must fast-forward");
    expect(result.text).not.toContain("driver ");
  });

  it.each(["v1.9.0", "candidate"])("stages the same tag for a direct upgrade from %s without changing the running checkout", async branch => {
    const app = path.join(root, `direct-${branch}`);
    git(root, "clone", "-q", "--depth", "1", "--branch", branch, pathToFileURL(origin).href, app);
    const before = git(app, "rev-parse", "HEAD");
    const upgrade = await readFile("deploy/upgrade.sh", "utf8");
    const prepare = upgrade.slice(upgrade.indexOf("prepare_source()"), upgrade.indexOf("clear_candidate_env()"));
    const result = spawnSync(bash, ["-c", [
      "set -euo pipefail", 'APP_DIR="$PWD/direct-$2" candidate="$PWD/build-$2" SCRIPT_DIR=$1',
      'UPGRADE_REF=latest-release SKIP_PULL=0 SKIP_BUILD=0 pinned_commit=""',
      'git_app() { git -C "$APP_DIR" "$@"; }', 'log() { echo "$*"; }', 'fail() { echo "$*" >&2; exit 1; }',
      'mkdir "$candidate"', prepare, "prepare_source",
    ].join("\n"), "--", path.resolve("deploy").replaceAll("\\", "/"), branch], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(git(path.join(root, `build-${branch}`), "rev-parse", "HEAD")).toBe(stable);
    expect(git(app, "rev-parse", "HEAD")).toBe(before);
  });

  it("refuses an older reinstall driver that would pull the live branch instead of staging the pin", async () => {
    const old = path.join(root, "old");
    git(root, "clone", "-q", "--no-tags", pathToFileURL(origin).href, old);
    await writeFile(path.join(old, "deploy/install.sh"), '#!/bin/bash\ngit -C "$APP_DIR" pull --ff-only origin\n');
    git(old, "commit", "-qam", "in-place installer");
    git(old, "tag", "v2.0.0");
    const repo = pathToFileURL(old).href;
    git(root, "clone", "-q", repo, "existing");
    const result = run("install", "existing", { REPO_URL: repo });
    expect(result.status).toBe(1);
    expect(result.text).toContain("Choose Update");
  });
});
