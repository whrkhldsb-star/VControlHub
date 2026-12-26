// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const lib = (name: string) => path.resolve("deploy/lib", name).replaceAll("\\", "/");

/** Run the installer's actual switch and failure trap. Only the service manager and site rendering are fixtures. */
async function switchProxy(target: "caddy" | "apache2", failure: "restart" | "after" | "none") {
  const root = await mkdtemp(path.join(tmpdir(), "vch-proxy-"));
  try {
    const file = target === "caddy" ? "caddy/Caddyfile" : "apache2/sites-available/next-proxy.conf";
    const config = path.join(root, "etc", file);
    await mkdir(path.dirname(config), { recursive: true });
    await writeFile(config, "3000\n");
    const source = (await readFile("deploy/install.sh", "utf8")).replaceAll("\r\n", "\n");
    const activate = source.slice(source.indexOf("install_proxy() {"), source.indexOf("\nmain() {"))
      .replace("save_proxy_state /etc", 'save_proxy_state "$PWD/etc"');
    const result = spawnSync(bash, ["-c", [
      "set -euo pipefail",
      'APP_DIR=$PWD DEPLOY_LOCK=$PWD/lock DOMAIN=example.test DESTDIR="" SKIP_PACKAGES=1 SKIP_RESTART=0',
      `source "${lib("release-paths.sh")}"`,
      `source "${lib("render-host.sh")}"`,
      'warn() { echo "$*" >&2; }', 'flock() { :; }', 'cleanup_build_stage() { :; }',
      'restore_release() { echo restore >> calls; }',
      'systemctl() {',
      '  echo "$*" >> calls',
      '  if [[ $1 == is-active || $1 == is-enabled ]]; then',
      '    if [[ $TARGET == apache2 || $3 == nginx || -f activated ]]; then return 0; fi',
      '    return 1',
      '  fi',
      '  if [[ $1 == restart && $FAILURE == restart ]]; then return 1; fi',
      '  if [[ $1 == reload-or-restart ]]; then cat "etc/$FILE" >> calls; fi',
      '}',
      'install_caddy() { if [[ $TARGET == caddy ]]; then stop_proxy_owner nginx; echo 3100 > "etc/$FILE"; fi; }',
      'install_apache() { if [[ $TARGET == apache2 ]]; then echo 3100 > "etc/$FILE"; mkdir -p etc/apache2/sites-enabled; touch etc/apache2/sites-enabled/next-proxy.conf; fi; }',
      activate,
      'begin_deployment vch',
      'work=$PWD/work cutover=1 started_new=1 managed_units=(vch-next) active_units=(vch-next)',
      'mkdir "$work"',
      'install_proxy',
      'touch activated',
      'if [[ $FAILURE == after ]]; then exit 1; fi',
      'cutover=0',
    ].join("\n")], {
      cwd: root, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, SKIP_CADDY: target === "caddy" ? "0" : "1", TARGET: target, FILE: file, FAILURE: failure },
    });
    if (result.error) throw result.error;
    return {
      status: result.status, stderr: result.stderr, siteEnabled: existsSync(path.join(root, "etc/apache2/sites-enabled/next-proxy.conf")),
      port: (await readFile(config, "utf8")).trim(), calls: await readFile(path.join(root, "calls"), "utf8"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("reverse proxy rollback on a change of web port", () => {
  it("restores the old Apache site and reloads it with its old port after a failed restart", async () => {
    const result = await switchProxy("apache2", "restart");
    expect(result.status).toBe(1);
    expect(result.port).toBe("3000");
    expect(result.siteEnabled).toBe(false);
    expect(result.calls).toContain("start vch-next\nreload-or-restart apache2\n3000");
  });

  it("returns the port to the original owner after a later failure", async () => {
    const result = await switchProxy("caddy", "after");
    expect(result.status).toBe(1);
    expect(result.port).toBe("3000");
    expect(result.calls).toContain("stop caddy");
    expect(result.calls).toContain("disable caddy\nenable nginx\nstart nginx");
  });

  it("keeps the proxy on the new port after successful activation", async () => {
    const result = await switchProxy("caddy", "none");
    expect(result.status, result.stderr).toBe(0);
    expect(result.port).toBe("3100");
    expect(result.calls).not.toContain("start nginx");
  });
});
