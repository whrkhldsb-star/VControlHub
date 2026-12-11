// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Content search against real directories and a real symlink. LOCAL nodes use
 * the real filesystem walk; for SFTP nodes the generated remote command is run
 * by a local `sh` instead of over SSH, so the real grep/cd/pwd chain decides
 * what is searched. Nothing outside the temp directories is read.
 */
const hoisted = vi.hoisted(() => ({ nodes: [] as Array<{ id: string; name: string; driver: string; basePath: string }> }));

vi.mock("@/lib/db", () => ({
  prisma: {
    storageNode: {
      findMany: vi.fn(async () => hoisted.nodes),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const node = hoisted.nodes.find((candidate) => candidate.id === where.id);
        // An Agent-managed server: commands go through the Agent, no SSH key needed.
        return node ? {
          ...node, teamId: null, host: null, port: null, username: null, hostKeySha256: null,
          server: { teamId: null, id: "srv", origin: "PLATFORM", agentTokenHash: null, operatingSystem: "LINUX", host: "sftp.test", port: 22, username: "files", connectionType: "SSH_KEY", managementMode: "AGENT", password: null, hostKeySha256: null, sshKey: null },
        } : null;
      }),
    },
    fileEntry: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/ssh/client", () => ({
  execRemoteCommand: vi.fn(async ({ command }: { command: string }) => {
    // Git for Windows can truncate a long -c argument. The full 100-file
    // batch also starts several GNU utilities per file on this host.
    const result = spawnSync("sh", ["-s"], { input: command, encoding: "utf8", timeout: process.platform === "win32" ? 60_000 : 20_000 });
    if (result.error) throw result.error;
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status };
  }),
}));

import { searchFileContents } from "../content-search";

const hasGrep = spawnSync("sh", ["-c", "command -v grep >/dev/null && test -d /proc/self/fd"]).status === 0;
function remoteRoot(name: string) {
  if (process.platform !== "win32") return name;
  const result = spawnSync("sh", ["-c", 'cygpath -au -- "$1"', "sh", name], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`cygpath failed for ${name}: ${result.stderr}`);
  return result.stdout.trim();
}

describe.skipIf(!hasGrep)("content search roots and symlinks (real files)", () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeAll(() => {
    // Expand Windows' short TEMP spelling before adding the test symlinks. MSYS may
    // otherwise map it to /tmp in one child and to the drive path in the next.
    base = mkdtempSync(join(realpathSync.native(tmpdir()), "vch-content-search-"));
    root = join(base, "root");
    outside = join(base, "outside");
    mkdirSync(join(root, "docs"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, "docs", "inside.txt"), "needle inside the node\n");
    writeFileSync(join(outside, "secret.txt"), "needle OUTSIDE the node\n");
    symlinkSync(outside, join(root, "docs", "link"), process.platform === "win32" ? "junction" : "dir");
    symlinkSync(root, join(base, "root-alias"), process.platform === "win32" ? "junction" : "dir");
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  const search = async (driver: "LOCAL" | "SFTP", searchPath?: string, basePath = root) => {
    hoisted.nodes = [{ id: `n-${driver}`, name: driver, driver, basePath: driver === "SFTP" ? remoteRoot(basePath) : basePath }];
    const response = await searchFileContents({ query: "needle", searchPath });
    return response.results.map((result) => ({ path: result.relativePath, snippets: result.snippets }));
  };

  it("LOCAL: the default whole-node search (no path) finds files", async () => {
    expect(await search("LOCAL")).toEqual([{ path: "docs/inside.txt", snippets: ["needle inside the node"] }]);
  });

  it("LOCAL: a sub-path still works and a symlinked sub-path out of the node is refused", async () => {
    expect((await search("LOCAL", "docs")).map((result) => result.path)).toEqual(["docs/inside.txt"]);
    expect(await search("LOCAL", "docs/link")).toEqual([]);
  });

  it("SFTP: a search path that is a link out of the node returns nothing from outside", async () => {
    const results = await search("SFTP", "docs/link");
    expect(results.flatMap((result) => result.snippets).join("\n")).not.toContain("OUTSIDE");
    expect(results).toEqual([]);
  });

  it("SFTP: whole-node and sub-path searches work, also when the node root itself is a symlink", async () => {
    expect((await search("SFTP")).map((result) => result.path)).toEqual(["docs/inside.txt"]);
    expect((await search("SFTP", "docs")).map((result) => result.path)).toEqual(["docs/inside.txt"]);
    expect((await search("SFTP", "", join(base, "root-alias"))).map((result) => result.path)).toEqual(["docs/inside.txt"]);
  });

  it("looks into the same kinds of files on a remote node as on a local one", async () => {
    // The remote command had a list of its own, without the names that have no extension and without four
    // of the extensions: a Dockerfile, a README or build.gradle was found on a local node only.
    const kinds = join(base, "kinds");
    mkdirSync(kinds);
    for (const name of ["notes.txt", "build.gradle", "app.dockerfile", "Dockerfile", "README", "Makefile", ".env", ".gitignore", "settings.properties"]) {
      writeFileSync(join(kinds, name), "needle\n");
    }
    // Not text: neither side opens it.
    writeFileSync(join(kinds, "photo.png"), "needle\n");
    const found = async (driver: "LOCAL" | "SFTP") => (await search(driver, undefined, kinds)).map((result) => result.path).sort();
    const local = await found("LOCAL");
    expect(local).toEqual([".env", ".gitignore", "Dockerfile", "Makefile", "README", "app.dockerfile", "build.gradle", "notes.txt", "settings.properties"]);
    expect(await found("SFTP")).toEqual(local);
  });

  it("says the results are incomplete when a node has more matches than the cap", async () => {
    // 101 matching files: 100 were returned with truncated=false.
    const many = join(base, "many");
    mkdirSync(many);
    for (let i = 0; i < 101; i += 1) writeFileSync(join(many, `f${String(i).padStart(3, "0")}.txt`), "needle\n");
    for (const driver of ["LOCAL", "SFTP"] as const) {
      hoisted.nodes = [{ id: `n-${driver}`, name: driver, driver, basePath: driver === "SFTP" ? remoteRoot(many) : many }];
      const response = await searchFileContents({ query: "needle" });
      expect(response.results).toHaveLength(100);
      expect(response.truncated).toBe(true);
    }
    // Exactly at the cap is complete.
    rmSync(join(many, "f100.txt"));
    for (const driver of ["LOCAL", "SFTP"] as const) {
      hoisted.nodes = [{ id: `n-${driver}`, name: driver, driver, basePath: driver === "SFTP" ? remoteRoot(many) : many }];
      const response = await searchFileContents({ query: "needle" });
      expect(response.results).toHaveLength(100);
      expect(response.truncated).toBe(false);
    }
  }, process.platform === "win32" ? 150_000 : 60_000); // Runs two full remote snippet batches.

  it("returns every listed SFTP match with its snippets, not only the first 20", async () => {
    const some = join(base, "some");
    mkdirSync(some);
    for (let i = 0; i < 21; i += 1) writeFileSync(join(some, `g${i}.txt`), `line needle ${i}\n`);
    hoisted.nodes = [{ id: "n-SFTP", name: "SFTP", driver: "SFTP", basePath: remoteRoot(some) }];
    const response = await searchFileContents({ query: "needle" });
    expect(response.results).toHaveLength(21);
    expect(response.results.every((result) => result.snippets.length === 1)).toBe(true);
  });

  it("does not trust a first-pass listing when opening the remote snippet", async () => {
    const { execRemoteCommand } = await import("@/lib/ssh/client");
    const file = `${remoteRoot(root)}/docs/link/secret.txt`;
    vi.mocked(execRemoteCommand).mockResolvedValueOnce({ exitCode: 0, stdout: Buffer.from(file + "\0").toString("base64"), stderr: "" });
    expect(await search("SFTP")).toEqual([]);
  });
});

