// @vitest-environment node
import { readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { transform } from "esbuild";
import { expect, it } from "vitest";

// Next bundles its own NFT without a declaration file.
const { nodeFileTrace, resolve } = require("next/dist/compiled/@vercel/nft");
const base = process.cwd();

function outsideRepo(relative: string) {
  // path.relative returns an absolute path for a different Windows drive.
  return path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep);
}

/** What Next's build would trace from these sources, and every path outside the repository it would have looked at. */
async function traced(entries: string[]) {
  const externalProbes = new Set<string>();
  const trace = await nodeFileTrace(entries, {
    base,
    processCwd: base,
    mixedModules: true,
    moduleSyncCatchall: true,
    // Match TraceEntryPointsPlugin's exclusion of third-party modules.
    ignore: (file: string) => file.split(path.sep).includes("node_modules"),
    resolve(id: string, ...args: unknown[]) {
      return resolve(id.startsWith("@/") ? path.resolve("src", id.slice(2)) : id, ...args);
    },
    async readFile(file: string) {
      // TraceEntryPointsPlugin feeds NFT transpiled modules. Like NFT's own reader, answer null for a
      // path that is not a file (a folder module's missing package.json), so resolution can try index.
      let source: string;
      try {
        source = await readFile(file, "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EISDIR") return null;
        throw error;
      }
      if (!/\.tsx?$/.test(file)) return source;
      const loader = file.endsWith(".tsx") ? "tsx" : "ts";
      return (await transform(source, { loader, format: "esm", target: "node22", jsx: "automatic" })).code;
    },
    async stat(file: string) {
      // Catch a regression before NFT can recurse through the actual user profile.
      if (outsideRepo(path.relative(base, file))) {
        externalProbes.add(file);
        return null;
      }
      return statSync(file, { throwIfNoEntry: false }) ?? null;
    },
  });
  return { trace, externalProbes };
}

it("keeps host directories out of Next's trace of runtime, SSH and backup paths", async () => {
  const entries = [
    "src/lib/runtime/platform-paths.ts",
    "src/lib/runtime/work-dirs.ts",
    "src/lib/command/service-ssh.ts",
    "scripts/lib/backup-verify.mjs",
    "scripts/lib/restore-lock.mjs",
  ];
  const { trace, externalProbes } = await traced(entries);
  expect([...trace.warnings]).toEqual([]);
  for (const entry of entries) expect(trace.fileList).toContain(path.normalize(entry));
  expect([...externalProbes]).toEqual([]);
  expect([...trace.fileList, ...trace.esmFileList].filter(outsideRepo)).toEqual([]);
});

/** Large directories of a Linux host: named alone or with something unknown behind it, each is listed file by file. */
const HOST_ROOTS = new Set(["bin", "boot", "dev", "etc", "home", "lib", "mnt", "opt", "proc", "root", "run", "sbin", "srv", "sys", "tmp", "usr", "var"]);
const HOST_BRANCHES = new Set(["home", "usr", "var"]);

it("names no large directory of the host in what the pages and routes load", async () => {
  const entries = readdirSync("src/app", { recursive: true, encoding: "utf8" })
    .filter((file) => /(?:^|[\\/])(?:route\.ts|page\.tsx|layout\.tsx)$/.test(file) && !file.includes("__tests__"))
    .map((file) => path.join("src/app", file));
  expect(entries.length).toBeGreaterThan(250);
  const { externalProbes } = await traced(entries);
  // Looking for a package goes up to the root (`/home/node_modules`).
  const named = [...externalProbes].map((file) => file.slice(path.parse(file).root.length).split(path.sep)).filter((parts) => !parts.includes("node_modules"));
  expect(named.filter((parts) => HOST_ROOTS.has(parts[0]!) && parts.length <= (HOST_BRANCHES.has(parts[0]!) ? 2 : 1))
    .map((parts) => `/${parts.join("/")}`)).toEqual([]);
}, 180_000);
