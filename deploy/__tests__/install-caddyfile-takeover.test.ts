// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const unix = (file: string) => path.resolve(file).replaceAll("\\", "/");
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

/** Runs install.sh's install_caddy into a DESTDIR whose /etc/caddy/Caddyfile holds `existing`. */
async function installCaddy(existing: string, takeOver = "") {
  const root = await mkdtemp(path.join(tmpdir(), "vch-caddy-"));
  roots.push(root);
  await mkdir(path.join(root, "etc/caddy"), { recursive: true });
  await writeFile(path.join(root, "etc/caddy/Caddyfile"), existing);
  const installer = await readFile("deploy/install.sh", "utf8");
  const slice = (from: string, to: string) => installer.slice(installer.indexOf(from), installer.indexOf(to));
  const result = spawnSync(bash, ["-c", [
    "set -euo pipefail",
    'cd -P -- "$(pwd -P)"',
    `DESTDIR=$PWD APP_DIR="${unix(".")}"`,
    `source "${unix("deploy/lib/listen-address.sh")}"`,
    "log() { :; }", "warn() { :; }", 'fail() { echo "$*" >&2; exit 1; }', "have_cmd() { :; }", "caddy() { :; }",
    `source "${unix("deploy/lib/render-host.sh")}"`,
    slice("install_caddy() {", "install_apache() {"),
    "install_caddy",
  ].join("\n")], {
    cwd: root, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, SKIP_CADDY: "0", SKIP_PACKAGES: "0", DOMAIN: "hub.example.test", APP_SLUG: "vcontrolhub", NEXT_HOST: "127.0.0.1", NEXT_PORT: "3000", SSH_WS_HOST: "127.0.0.1", SSH_WS_PORT: "3001", TAKE_OVER_CADDYFILE: takeOver },
  });
  const files = await readdir(path.join(root, "etc/caddy"));
  return {
    status: result.status, stderr: result.stderr,
    caddyfile: await readFile(path.join(root, "etc/caddy/Caddyfile"), "utf8"),
    copies: await Promise.all(files.filter(name => name.startsWith("Caddyfile.bak.")).map(name => readFile(path.join(root, "etc/caddy", name), "utf8"))),
  };
}

describe("the installer's Caddyfile on a host where Caddy may serve other sites", () => {
  const otherSites = "shop.example.test {\n\treverse_proxy 127.0.0.1:8080\n}\n";

  it("stops, saying what to do, before it replaces a Caddyfile it did not write", async () => {
    const result = await installCaddy(otherSites);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("was not written by this installer and may serve other sites");
    expect(result.stderr).toContain("TAKE_OVER_CADDYFILE=1");
    expect(result.caddyfile).toBe(otherSites);
    expect(result.copies).toEqual([]);
  });

  it("replaces it with TAKE_OVER_CADDYFILE=1 and keeps a copy next to it", async () => {
    const result = await installCaddy(otherSites, "1");
    expect(result.status, result.stderr).toBe(0);
    expect(result.caddyfile).toMatch(/^# Managed by VControlHub installer: vcontrolhub\n/);
    expect(result.caddyfile).toContain("hub.example.test");
    expect(result.copies).toEqual([otherSites]);
  });

  it("re-renders its own Caddyfile and keeps the previous one", async () => {
    const own = "# Managed by VControlHub installer: vcontrolhub\nold.example.test {\n}\n";
    const result = await installCaddy(own);
    expect(result.status, result.stderr).toBe(0);
    expect(result.caddyfile).toContain("hub.example.test");
    expect(result.copies).toEqual([own]);
  });
});
