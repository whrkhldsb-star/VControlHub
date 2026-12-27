import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runningBuildLabel } from "@/lib/runtime/build-info";
import { buildCommit, recordBuild } from "../lib/build-info.mjs";

it("keeps the published build identity when the checkout advances", async () => {
  const root = await mkdtemp(join(tmpdir(), "vch-build-"));
  await mkdir(join(root, ".next"));
  await writeFile(join(root, ".next/BUILD_ID"), "build-one");
  expect(await runningBuildLabel(root)).toBeNull();
  await writeFile(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
  recordBuild(root, { VCH_BUILD_COMMIT: "a".repeat(40) }, "unexpanded");
  await writeFile(join(root, "package.json"), JSON.stringify({ version: "1.2.4" }));
  expect(await runningBuildLabel(root)).toBe("VControlHub v1.2.3 · aaaaaaaaaaaa");
  await writeFile(join(root, ".next/BUILD_ID"), "build-two");
  expect(await runningBuildLabel(root)).toBeNull();
});

it("prefers the archive commit, rejects malformed overrides and never guesses a parent checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "vch-source-"));
  expect(buildCommit(root, {}, "unexpanded")).toBeNull();
  expect(() => buildCommit(root, { VCH_BUILD_COMMIT: "main" }, "unexpanded")).toThrow(/commit ID/);
  expect(buildCommit(root, { VCH_BUILD_COMMIT: "b".repeat(40) }, "a".repeat(40))).toBe("a".repeat(40));
});
