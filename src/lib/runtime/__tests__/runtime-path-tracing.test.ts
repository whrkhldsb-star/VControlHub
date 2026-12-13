// @vitest-environment node
import { statSync } from "node:fs";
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

it("keeps host directories out of Next's trace of runtime, SSH and backup paths", async () => {
  const entries = [
    "src/lib/runtime/platform-paths.ts",
    "src/lib/runtime/work-dirs.ts",
    "src/lib/command/service-ssh.ts",
    "scripts/lib/backup-common.mjs",
  ];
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
      return (await transform(source, { loader, format: "esm", target: "node22" })).code;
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
  expect([...trace.warnings]).toEqual([]);
  for (const entry of entries) expect(trace.fileList).toContain(path.normalize(entry));
  expect([...externalProbes]).toEqual([]);
  expect([...trace.fileList, ...trace.esmFileList].filter(outsideRepo)).toEqual([]);
});
