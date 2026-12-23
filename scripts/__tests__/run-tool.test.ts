// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("runs the built tool with the installation's settings, and the source where nothing is built", () => {
  const root = mkdtempSync(join(tmpdir(), "vch-run-tool-"));
  const run = () => spawnSync(process.execPath, [resolve("scripts/run-tool.mjs"), "tool", "one two", "$HOME"], { cwd: root, encoding: "utf8" });
  const report = (from: string) => `console.log(JSON.stringify(["${from}", process.env.VCH_TOOL_A, process.env.VCH_TOOL_B, process.argv.slice(2)]));`;
  try {
    for (const folder of ["dist", "scripts"]) mkdirSync(join(root, folder));
    writeFileSync(join(root, ".env"), "VCH_TOOL_A=base\nVCH_TOOL_B=base\n");
    writeFileSync(join(root, ".env.runtime"), "VCH_TOOL_B=service\n");
    writeFileSync(join(root, "scripts/tool.ts"), `const exitCode: number = 3;\n${report("source")}\nprocess.exit(exitCode);\n`);
    writeFileSync(join(root, "dist/tool.js"), report("built"));
    const built = run();
    expect(JSON.parse(built.stdout), built.stderr).toEqual(["built", "base", "service", ["one two", "$HOME"]]);
    expect(built.status).toBe(0);

    rmSync(join(root, "dist"), { recursive: true });
    const source = run();
    expect(JSON.parse(source.stdout), source.stderr).toEqual(["source", "base", "service", ["one two", "$HOME"]]);
    expect(source.status).toBe(3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
