// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const gitBash = path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
const common = path.resolve("deploy/lib/common.sh").replaceAll("\\", "/");
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

const valid = {
  DATABASE_URL: "postgresql://app:secret@db.internal:5432/app", AUTH_SESSION_SECRET: "s".repeat(40), ADMIN_INITIAL_PASSWORD: "admin-password",
  SSH_WS_SECRET: "w".repeat(48), STORAGE_DIRECT_ACCESS_SECRET: "d".repeat(48), ENCRYPTION_KEY: "e".repeat(48),
};

/** Runs common.sh's checks the way check.sh, install.sh and preflight.sh source them. */
function run(script: string, env: Record<string, string> = {}) {
  const result = spawnSync(bash, ["-c", `set -euo pipefail\nfail() { echo "FAIL $*" >&2; exit 1; }\nsource "${common}"\n${script}`], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the deploy scripts' shared production checks", () => {
  it("accepts real settings and names the file the others come from", () => {
    expect(run('require_production_settings .env.local && echo ok', valid)).toMatchObject({ status: 0, stdout: "ok\n" });
  });

  it.each([
    ["a missing setting", { ENCRYPTION_KEY: "" }, "ENCRYPTION_KEY is missing in .env.local"],
    ["a template placeholder", { DATABASE_URL: "REPLACE_WITH_DATABASE_URL" }, "DATABASE_URL still contains a placeholder in .env.local"],
    ["a masked value copied from a log", { ADMIN_INITIAL_PASSWORD: "***" }, "ADMIN_INITIAL_PASSWORD still contains a placeholder"],
    ["the example domain", { DATABASE_URL: "postgresql://app@db.example.com/app" }, "DATABASE_URL still contains a placeholder"],
    ["a short session secret", { AUTH_SESSION_SECRET: "short-but-real" }, "AUTH_SESSION_SECRET is shorter than 32 characters"],
    ["a carriage return in a signing key", { SSH_WS_SECRET: "w".repeat(47) + "\r" }, "SSH_WS_SECRET contains a carriage return"],
    ["surrounding whitespace in a key", { ENCRYPTION_KEY: " " + "e".repeat(47) }, "ENCRYPTION_KEY has leading or trailing whitespace"],
    ["a malformed previous key", { ENCRYPTION_KEY_PREVIOUS: "old " }, "ENCRYPTION_KEY_PREVIOUS has leading or trailing whitespace"],
    ["a placeholder previous key", { ENCRYPTION_KEY_PREVIOUS: "CHANGE_ME" }, "ENCRYPTION_KEY_PREVIOUS still contains a placeholder"],
    ["a demo switch", { SEED_DEMO_DATA: "true" }, "SEED_DEMO_DATA=true is unsafe for production"],
  ])("refuses %s without printing secret values", (_name, change, message) => {
    const result = run("require_production_settings .env.local", { ...valid, ...change });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    for (const secret of ["s".repeat(40), "admin-password", "d".repeat(48)]) expect(result.stderr).not.toContain(secret);
  });

  it("generates secrets of letters and digits, as long as asked", () => {
    const result = run("random_secret 48; echo; random_secret 48; echo; random_secret 16");
    expect(result.status, result.stderr).toBe(0);
    const [first, second, short] = result.stdout.trim().split("\n");
    expect(first).toMatch(/^[A-Za-z0-9]{48}$/);
    expect(second).toMatch(/^[A-Za-z0-9]{48}$/);
    expect(second).not.toBe(first);
    expect(short).toMatch(/^[A-Za-z0-9]{16}$/);
  });

  it("prefers the runtime settings an installer wrote", async () => {
    const app = await mkdtemp(path.join(tmpdir(), "vch-common-"));
    roots.push(app);
    const dir = app.replaceAll("\\", "/");
    expect(run(`installed_env_file "${dir}"`).stdout).toBe(`${dir}/.env.local`);
    await writeFile(path.join(app, ".env.runtime"), "");
    expect(run(`installed_env_file "${dir}"`).stdout).toBe(`${dir}/.env.runtime`);
  });

  it("hands the gateway probe its listener and any extra settings", async () => {
    const bin = await mkdtemp(path.join(tmpdir(), "vch-common-bin-"));
    roots.push(bin);
    await writeFile(path.join(bin, "node"), '#!/usr/bin/env bash\nprintf "%s|%s|%s|%s|%s\\n" "$1" "$SSH_WS_HOST" "$SSH_WS_PORT" "$SSH_WS_ALLOWED_ORIGINS" "${NODE_ENV:-}"\n', { mode: 0o755 });
    const result = run(`PATH="$PROBE_BIN:$PATH" run_ssh_gateway_probe /srv/app "" NODE_ENV=production`, {
      PROBE_BIN: spawnSync(bash, ["-c", 'cygpath -u "$1" 2>/dev/null || printf %s "$1"', "--", bin], { encoding: "utf8" }).stdout.trim(),
      SSH_WS_HOST: "127.0.0.42", SSH_WS_PORT: "4801", SSH_WS_ALLOWED_ORIGINS: "https://console.test",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("/srv/app/scripts/check-ssh-gateway.mjs|127.0.0.42|4801|https://console.test|production\n");
  });
});
