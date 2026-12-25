// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";

async function validate(prefix: string) {
  const installer = await readFile("deploy/install.sh", "utf8");
  const scope = installer.slice(installer.indexOf("validate_install_scope() {"), installer.indexOf("create_runtime_dirs() {"));
  return spawnSync(bash, ["-c", ['fail() { echo "$*" >&2; exit 1; }', scope, "validate_install_scope"].join("\n")], {
    encoding: "utf8", timeout: 30_000,
    env: { ...process.env, APP_SLUG: "vcontrolhub", SERVICE_PREFIX: prefix, DESTDIR: "", SKIP_SYSTEMD: "0", SKIP_RESTART: "0", APP_DIR: "/opt/VControlHub" },
  });
}

it.each(["vch;touch x", "../next", "-next", "a b", "vch|x"])("refuses the service prefix %j before it names a unit or reaches sed", async prefix => {
  const result = await validate(prefix);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Unsafe SERVICE_PREFIX");
});

it.each(["vcontrolhub", "my-console", "Hub_2.prod@a"])("accepts the service prefix %j the upgrade and the uninstall accept", async prefix => {
  expect((await validate(prefix)).status).toBe(0);
});
