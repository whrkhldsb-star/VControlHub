// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const windows = process.platform === "win32";

/** The Python the installer runs to write .env.runtime, lifted out of install.sh as it is. */
async function runtimeEnvScript() {
  const source = (await readFile("deploy/install.sh", "utf8")).replaceAll("\r\n", "\n");
  const match = /create_runtime_env_file\(\)[\s\S]*?python3 - [^\n]*<<'PY'\n([\s\S]*?)\nPY\n/.exec(source);
  if (!match) throw new Error("runtime env script not found in install.sh");
  return match[1]!;
}

async function generate(envLocal: string, envRuntime: string) {
  const root = await mkdtemp(path.join(tmpdir(), "vch-runtime-env-"));
  roots.push(root);
  const script = path.join(root, "gen.py");
  const source = path.join(root, ".env.local");
  const dest = path.join(root, ".env.runtime");
  await writeFile(script, await runtimeEnvScript());
  await writeFile(source, envLocal);
  await writeFile(dest, envRuntime);
  const result = spawnSync(windows ? "python" : "python3", [script, source, dest], { encoding: "utf8" });
  return { status: result.status, stderr: result.stderr, runtime: await readFile(dest, "utf8") };
}

describe("deploy/install.sh runtime environment file", () => {
  it("writes the selected service account and prefix to both install environments", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "vch-install-identity-"));
    roots.push(root);
    await mkdir(path.join(root, "lib"));
    for (const file of ["install.sh", "lib/listen-address.sh", "lib/release-paths.sh", "lib/quick-service-paths.sh", "lib/common.sh", "lib/render-host.sh"]) {
      const source = (await readFile(`deploy/${file}`, "utf8")).replaceAll("\r\n", "\n");
      await writeFile(path.join(root, file), file === "install.sh" ? source.replace(/^main "\$@"$/m, "") : source);
    }
    await writeFile(path.join(root, ".env.local"), 'APP_USER="old"\nSERVICE_PREFIX="old"\n');
    const bash = windows ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "/bin/bash";
    const result = spawnSync(bash, ["-c", "source ./install.sh; sync_installer_env_overrides"], { cwd: root, encoding: "utf8", env: { ...process.env, APP_DIR: ".", SOURCE_DIR: ".", ENV_FILE: ".env.local", APP_SLUG: "brand", APP_USER: "svc-brand", SERVICE_PREFIX: "tenant-units", SKIP_SYSTEMD: "1" } });
    expect(result.status, result.stderr).toBe(0);
    const local = await readFile(path.join(root, ".env.local"), "utf8");
    const { status, runtime } = await generate(local, "APP_USER=stale\nSERVICE_PREFIX=old\n");
    expect(status).toBe(0);
    for (const env of [local, runtime]) {
      expect(env).toContain('APP_USER="svc-brand"');
      expect(env).toContain('SERVICE_PREFIX="tenant-units"');
      expect(env).toContain('APP_SLUG="brand"');
    }
  });
  it("takes DATABASE_URL from the env file, which is what the migrations and the seed used", async () => {
    // It used to be kept from the old runtime file: the new database was migrated and seeded, the service
    // kept connecting to the old one.
    const { status, runtime } = await generate(
      'DATABASE_URL="postgresql://u:NEWPASS@db.new/app"\nPORT=3000\n',
      'DATABASE_URL="postgresql://u:OLDPASS@db.old/app"\n',
    );
    expect(status).toBe(0);
    expect(runtime).toContain("NEWPASS");
    expect(runtime).not.toContain("OLDPASS");
  });

  it("keeps the secrets the running service already holds, and says so when the env file differs", async () => {
    const { runtime, stderr } = await generate(
      'AUTH_SESSION_SECRET="brand-new-secret-value-0123456789"\nENCRYPTION_KEY="same-key-0123456789abcdef"\n',
      'AUTH_SESSION_SECRET="old-secret-value-0123456789abcd"\nENCRYPTION_KEY="same-key-0123456789abcdef"\n',
    );
    expect(runtime).toContain("old-secret-value-0123456789abcd");
    expect(runtime).not.toContain("brand-new-secret-value");
    expect(stderr).toContain("WARNING: AUTH_SESSION_SECRET");
    // An unchanged value is not worth a warning.
    expect(stderr).not.toContain("ENCRYPTION_KEY");
  });
});
