// @vitest-environment node
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "bash";

it.each(["next", "latest-release"])("stages %s in the candidate while the installed Git tree and data stay live", async channel => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vch-bootstrap-install-"));
  const app = path.join(root, "app");
  const origin = path.join(root, "origin").replaceAll("\\", "/");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", ...args], { encoding: "utf8" }).trim();
  try {
    await mkdir(path.join(origin, "deploy"), { recursive: true });
    git(origin, "init", "-q", "-b", "main");
    await writeFile(path.join(origin, ".gitattributes"), "* text eol=lf\n");
    await writeFile(path.join(origin, "deploy/install.sh"), "exit 34\n");
    await writeFile(path.join(origin, "version"), "installed");
    git(origin, "add", ".");
    git(origin, "commit", "-qm", "old");
    const repo = pathToFileURL(origin).href;
    git(root, "clone", "-q", "--branch", "main", "--depth", "1", repo, "app");
    await mkdir(path.join(app, "tenant"));
    await writeFile(path.join(app, "tenant/data"), "live");
    await writeFile(path.join(app, ".env.local"), "STORAGE_ROOT=./tenant\n");
    const installer = await readFile("deploy/install.sh", "utf8");
    const sync = installer.slice(installer.indexOf("sync_source()"), installer.indexOf("write_env_if_missing()"));
    git(origin, "checkout", "-qb", "next");
    await writeFile(path.join(origin, "version"), "candidate");
    await writeFile(path.join(origin, "deploy/install.sh"), [
      "set -euo pipefail", "APP_USER=fixture", 'source "$LIB/release-paths.sh"', 'source "$LIB/listen-address.sh"',
      'fail() { echo "$*" >&2; exit 1; }', "log() { :; }", "warn() { :; }", "create_data_dir() { :; }", "chown() { :; }",
      sync, 'work="$PWD/stage"', 'mkdir -p "$work/new"', 'sync_source "$work/new"',
      '[[ "$(git -C "$work/new" rev-parse HEAD)" == "$INSTALL_COMMIT" ]]',
    ].join("\n").replaceAll("\r\n", "\n"));
    git(origin, "commit", "-qam", "new");
    if (channel === "latest-release") git(origin, "tag", "-a", "v1.2.3", "-m", "stable");
    const bootstrap = path.resolve("deploy/bootstrap.sh").replaceAll("\\", "/");
    const harness = [
      'id() { echo 0; }', 'export APP_DIR="$PWD/app"',
      'unset ENV_FILE RUNTIME_ENV_FILE STORAGE_ROOT DOWNLOAD_ROOT BACKUP_DIR ARIA2_RPC_DIR FILE_VERSION_DIR',
      'unset MEDIA_UPLOAD_TMP_DIR MEDIA_THUMB_CACHE_DIR IMAGE_UPLOAD_DIR VCH_STORAGE_ROOT',
      'source "$1"',
    ].join("\n");
    const result = await run(bash, ["-c", harness, "--", bootstrap], {
      cwd: root, env: {
        ...process.env, REPO_URL: repo, BRANCH: channel === "next" ? "next" : "", UPGRADE_REF: "", VCONTROLHUB_ACTION: "install",
        LIB: path.resolve("deploy/lib").replaceAll("\\", "/"), VCONTROLHUB_ASSUME_DEFAULTS: "1",
      },
    });
    const staged = path.join(root, "stage/new");
    expect(git(staged, "branch", "--show-current"), result.stderr).toBe(channel === "next" ? "next" : "");
    expect(git(staged, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "HEAD"));
    expect(await readFile(path.join(staged, "version"), "utf8")).toBe("candidate");
    expect(existsSync(path.join(staged, "tenant"))).toBe(false);
    expect(existsSync(path.join(staged, ".env.local"))).toBe(false);
    expect(git(app, "branch", "--show-current")).toBe("main");
    expect(await readFile(path.join(app, "version"), "utf8")).toBe("installed");
    expect(await readFile(path.join(app, "tenant/data"), "utf8")).toBe("live");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("restores the dirty catalog of an older checkout before pulling", async () => {
  const app = await mkdtemp(path.join(os.tmpdir(), "vch-catalog-"));
  try {
    await run("git", ["-C", app, "init", "-q"]);
    await mkdir(path.join(app, "docs"));
    const catalog = path.join(app, "docs/route-catalog.json");
    await writeFile(catalog, "original");
    await run("git", ["-C", app, "update-index", "--add", "docs/route-catalog.json"]);
    await writeFile(catalog, "regenerated");
    const script = await readFile("deploy/install.sh", "utf8");
    const restore = script.match(/for catalog_path in [^\n]+; do[\s\S]+?\n\s*done/);
    expect(restore).toBeTruthy();
    await run("bash", ["-ec", restore![0]], { cwd: app, env: { ...process.env, APP_DIR: "." } });
    expect(await readFile(catalog, "utf8")).toBe("original");
  } finally {
    await rm(app, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform !== "linux")("installer destination ownership", () => {
  it.each(["clone", "archive", "wrong origin", "nested checkout"])("refuses a nonempty %s destination before host setup", async mode => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vch-install-target-"));
    const app = path.join(root, "app");
    const requestedRemote = path.join(root, "unreachable-origin");
    try {
      await mkdir(app);
      await writeFile(path.join(app, ".local-backup"), "retained");
      if (mode === "wrong origin" || mode === "nested checkout") {
        const repo = mode === "wrong origin" ? app : root;
        await run("git", ["-C", repo, "init", "-q"]);
        await run("git", ["-C", repo, "remote", "add", "origin", mode === "wrong origin" ? "unrelated" : requestedRemote]);
        if (mode === "wrong origin") {
          // A second, matching URL does not change where git actually fetches.
          await run("git", ["-C", repo, "config", "--add", "remote.origin.url", requestedRemote]);
        }
      }
      await expect(run("bash", ["deploy/install.sh"], {
        env: {
          ...process.env, APP_DIR: app, SOURCE_DIR: process.cwd(), REPO_URL: mode === "archive" ? "" : requestedRemote,
          DESTDIR: path.join(root, "fakeroot"), INSTALL_SYSTEMD_UNITS: "1", SKIP_RESTART: "1", SKIP_PACKAGES: "1",
        },
      })).rejects.toMatchObject({
        stderr: expect.stringContaining("Refusing nonempty APP_DIR"),
        stdout: expect.not.stringContaining("Syncing application"),
      });
      expect(await readFile(path.join(app, ".local-backup"), "utf8")).toBe("retained");
      expect(existsSync(path.join(root, "fakeroot"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("clones into an empty directory and updates the matching checkout", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vch-install-clone-"));
    const origin = path.join(root, "origin");
    const app = path.join(root, "app");
    const git = (...args: string[]) => run("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    try {
      await mkdir(origin);
      await mkdir(app);
      await git("init", "-q");
      await writeFile(path.join(origin, "version"), "one");
      await mkdir(path.join(origin, "uploads"));
      await writeFile(path.join(origin, "uploads/.gitkeep"), "");
      await git("add", "version", "uploads/.gitkeep");
      await git("commit", "-qm", "one");
      const installer = await readFile("deploy/install.sh", "utf8");
      const directoryFunctions = installer.slice(installer.indexOf("record_created_data_dir()"), installer.indexOf("prepare_quick_service_storage()"));
      const sync = installer.slice(installer.indexOf("is_app_source_tree()"), installer.indexOf("write_env_if_missing()"));
      const runSync = () => run("bash", ["-c", [
        "set -euo pipefail", "log() { :; }", "warn() { :; }", "fail() { echo \"$*\" >&2; exit 1; }",
        "chown() { :; }", directoryFunctions, sync, "sync_source",
      ].join("\n")], { env: { ...process.env, APP_USER: "app", INSTANCE_STATE_DIR: root, APP_DIR: app, REPO_URL: origin, SOURCE_DIR: process.cwd() } });
      await runSync();
      expect(await readFile(path.join(app, "version"), "utf8")).toBe("one");
      const inventory = await readFile(path.join(root, "directories"), "utf8");
      expect(inventory.split("\n").filter(row => row.startsWith("tree\t")).map(row => row.split("\t")[2])).toContain(path.join(app, "uploads"));
      await writeFile(path.join(app, ".env.local"), "retained");
      await writeFile(path.join(origin, "version"), "two");
      await git("commit", "-qam", "two");
      await runSync();
      expect(await readFile(path.join(app, "version"), "utf8")).toBe("two");
      expect(await readFile(path.join(app, ".env.local"), "utf8")).toBe("retained");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function hasRsync() {
  try {
    execFileSync("rsync", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Installing from a release archive or another checkout copies the source into APP_DIR with rsync. A pattern
 * without a leading slash matches a directory of that name at any depth: "downloads", "backups" and "logs", meant
 * for the runtime data at the top of the install, also left out src/lib/downloads, the downloads and backups pages
 * with their routes, and the AI operations log route. A fresh install then failed to build; an upgrade kept the
 * old copies of those directories beside the new code. The other tests replace rsync with a stub.
 */
describe.skipIf(process.platform !== "linux")("installer source sync", () => {
  it.each(hasRsync() ? ["rsync", "tar"] : ["tar"])("copies release files and preserves installed environments and data via %s", async tool => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vch-install-sync-"));
    const source = path.join(root, "source");
    const target = path.join(root, "app");
    const put = async (base: string, file: string, content = "x") => {
      await mkdir(path.dirname(path.join(base, file)), { recursive: true });
      await writeFile(path.join(base, file), content);
    };
    try {
      const sourceFiles = [
        "src/lib/downloads/service.ts",
        "src/app/downloads/page.tsx",
        "src/app/api/downloads/route.ts",
        "src/app/backups/page.tsx",
        "src/app/api/backups/route.ts",
        "src/app/api/ai/ops/logs/route.ts",
        "src/lib/storage/service.ts",
        "src/app/uploads/page.tsx",
        "src/lib/tmp/helper.ts",
        "src/lib/distance.ts", ".env.example", "src/fixtures/.env.local",
        "package.json",
      ];
      for (const file of sourceFiles) await put(source, file, "new");
      // What a working checkout carries and an install must not take.
      const sourceOnly = [
        ".git/config", "node_modules/pkg/index.js", ".next/BUILD_ID", "dist/server.js", ".env", ".env.local", ".env.runtime", ".env.production.local", ".env.custom", ".env.archive-only",
        "storage/file.bin", "backups/dump.sql", "downloads/movie.mkv", "uploads/a.png", "logs/app.log", "tmp/work", "coverage/index.html",
      ];
      for (const file of sourceOnly) await put(source, file, "from-source");
      // What the install already holds: its own runtime data, and a source file the new version dropped.
      const runtime = [".env.local", ".env.runtime", ".env.production.local", ".env.custom", ".env.only-on-host", "storage/kept.bin", "backups/kept.sql", "downloads/kept.mkv", "uploads/kept.png", "logs/kept.log", "tmp/kept"];
      for (const file of runtime) await put(target, file, "kept");
      await put(target, "customer-data/nested/kept", "tenant data");
      await put(target, "customer-images/kept", "image");
      await put(target, "backup-cache/storage/vps-backups/kept", "backup");
      const settings = 'IMAGE_UPLOAD_DIR=./customer-images\nVCH_STORAGE_ROOT=./backup-cache\nexport STORAGE_ROOT = "$APP_DIR/customer-data/nested" # installed path\n';
      await put(target, ".env.local", settings);
      await put(target, "src/lib/downloads/removed-in-this-version.ts", "old");

      const script = await readFile("deploy/install.sh", "utf8");
      const sync = script.slice(script.indexOf("sync_source()"), script.indexOf("write_env_if_missing()"));
      const runSync = () => run("bash", ["-c", [
        "set -euo pipefail", 'source deploy/lib/release-paths.sh', 'source deploy/lib/listen-address.sh', "validate_source_target() { :; }",
        'fail() { echo "$*" >&2; exit 1; }', "log() { :; }", "warn() { :; }", "chown() { :; }", "create_data_dir() { :; }",
        'have_cmd() { [[ "$1" == "$COPY_TOOL" ]]; }', sync, "sync_source",
      ].join("\n")], { env: { ...process.env, COPY_TOOL: tool, APP_USER: "fixture", APP_DIR: target, SOURCE_DIR: source, REPO_URL: "" } });
      await runSync();
      expect(await readFile(path.join(target, ".env.example"), "utf8")).toBe("new");

      for (const file of sourceFiles) expect(existsSync(path.join(target, file)), file).toBe(true);
      for (const file of sourceOnly) expect(existsSync(path.join(target, file)) && (await readFile(path.join(target, file), "utf8")) === "from-source", file).toBe(false);
      for (const file of runtime) expect(await readFile(path.join(target, file), "utf8"), file).toBe(file === ".env.local" ? settings : "kept");
      expect(await readFile(path.join(target, "customer-data/nested/kept"), "utf8")).toBe("tenant data");
      expect(await readFile(path.join(target, "customer-images/kept"), "utf8")).toBe("image");
      expect(await readFile(path.join(target, "backup-cache/storage/vps-backups/kept"), "utf8")).toBe("backup");
      if (tool === "rsync") {
        const docs = await readFile("deploy/README.md", "utf8");
        const command = docs.match(/rsync -a --delete [\s\S]*?(?=  \/opt\/VControlHub\/ root@new-server:)/)?.[0];
        expect(command).toBeDefined();
        // Replay the documented filters with local endpoints and without ownership changes.
        const stage = path.join(root, "first-hop");
        await run("bash", ["-c", command!.replace("--chown=root:root --chmod=go-w", "") + ' "$1/" "$2/"', "--", source, stage]);
        for (const file of [".env", ".env.local", ".env.runtime", ".env.production.local", ".env.custom", ".env.archive-only"]) {
          expect(existsSync(path.join(stage, file)), file).toBe(false);
        }
        for (const file of [".env.example", "src/fixtures/.env.local"]) {
          expect(await readFile(path.join(stage, file))).toEqual(await readFile(path.join(target, file)));
        }
      }
      if (tool === "rsync") expect(existsSync(path.join(target, "src/lib/downloads/removed-in-this-version.ts"))).toBe(false);
      // A configured data subtree under release source cannot be separated safely.
      await put(target, ".env.local", 'STORAGE_ROOT="${APP_DIR}/src/lib/storage"\n');
      await put(target, "obsolete-marker", "before copy");
      await expect(runSync()).rejects.toMatchObject({ stderr: expect.stringContaining("overlaps release source") });
      expect(await readFile(path.join(target, "obsolete-marker"), "utf8")).toBe("before copy");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
