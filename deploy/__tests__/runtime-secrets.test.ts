// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const describeLinux = process.platform === "linux" ? describe : describe.skip;

/** Runs ensure_runtime_secrets on a runtime file and an environment file with these contents (null: no file). */
async function ensure(runtime: string | null, local: string | null) {
  const root = await mkdtemp(path.join(tmpdir(), "vch-secrets-"));
  roots.push(root);
  const files = [path.join(root, ".env.runtime"), path.join(root, ".env.local")];
  for (const [index, content] of [runtime, local].entries()) if (content !== null) await writeFile(files[index]!, content);
  const script = `set -euo pipefail; log() { :; }; fail() { echo "$*" >&2; exit 1; }
source "${path.resolve("deploy/lib/listen-address.sh")}"; source "${path.resolve("deploy/lib/runtime-secrets.sh")}"; ensure_runtime_secrets "$@"`;
  const result = spawnSync("bash", ["-c", script, "bash", ...files], { encoding: "utf8" });
  const read = (file: string) => readFile(file, "utf8").catch(() => null);
  return { status: result.status, runtime: await read(files[0]!), local: await read(files[1]!) };
}

const secret = (env: string | null) => env?.match(/^STORAGE_DIRECT_ACCESS_SECRET="(.*)"$/m)?.[1];

// Installations from before STORAGE_DIRECT_ACCESS_SECRET existed could never enable target direct connections, and
// the upgrade's own check refuses an environment file without it.
describeLinux("deploy/lib/runtime-secrets.sh", () => {
  it("adds a missing direct-access secret to both files, with one value, under set -euo pipefail", async () => {
    const { status, runtime, local } = await ensure('DOMAIN="panel.example.com"', "DOMAIN=panel.example.com\n");
    expect(status).toBe(0);
    expect(runtime).toMatch(/^DOMAIN="panel\.example\.com"\nSTORAGE_DIRECT_ACCESS_SECRET="[0-9a-f]{48}"\n$/);
    expect(secret(local)).toBe(secret(runtime));
  });

  it("gives the file without it the value the other already holds, and replaces none", async () => {
    const existing = 'STORAGE_DIRECT_ACCESS_SECRET="keep-this-value-0123456789abcdef"\n';
    const { runtime, local } = await ensure(existing, "SAVED=1\n");
    expect(runtime).toBe(existing);
    expect(local).toBe("SAVED=1\n" + existing);
    expect((await ensure(existing, existing)).local).toBe(existing);
  });

  it("fills an empty value once and leaves a file that does not exist alone", async () => {
    const { runtime, local } = await ensure(null, "STORAGE_DIRECT_ACCESS_SECRET=\n");
    expect(runtime).toBeNull();
    expect(local).toMatch(/^STORAGE_DIRECT_ACCESS_SECRET=\nSTORAGE_DIRECT_ACCESS_SECRET="[0-9a-f]{48}"\n$/);
  });
});
