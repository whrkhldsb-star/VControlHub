// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ESLint } from "eslint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * `npm run arch:check` is a gate: against a fixture tree it records a baseline,
 * passes at that baseline, fails on a regression, refuses to raise the baseline
 * over that regression, and fails while an improvement is left unrecorded.
 */
const repo = path.resolve(".");
// tsx through node itself: the node_modules/.bin shim is a .cmd on Windows.
const tsxCli = path.join(repo, "node_modules", "tsx", "dist", "cli.mjs");

const eslint = new ESLint({ cwd: repo });
async function errors(filePath: string, code: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return result?.messages.filter((message) => message.severity === 2).map((message) => message.ruleId);
}

it("locks zero-debt rules in the production ESLint config without blocking canonical helpers or test imports", async () => {
  const ui = 'import "@/app/page"; export * from "@/components/ui";';
  const helper = "export function isRecord() { return true; }";
  expect(await errors("src/lib/jobs/service.ts", `${ui} ${helper}`)).toEqual([
    "no-restricted-imports",
    "no-restricted-syntax",
    "no-restricted-imports",
    "no-restricted-syntax",
  ]);
  expect(await errors("src/lib/jobs/__tests__/service.test.ts", ui)).toEqual([]);
  expect(await errors("src/lib/type-guards.ts", helper)).toEqual([]);
  expect(await errors("src/lib/type-guards.ts", "export const formatTime = () => ''; ")).toEqual(["no-restricted-syntax"]);
  expect(await errors("src/app/view.tsx", "export const formatSize = formatImageSize;")).toEqual([]);
  expect(await errors("src/app/api/x/route.ts", 'import { prisma } from "@/lib/db"; import { Prisma } from "@prisma/client"; export { prisma, Prisma };')).toEqual([
    "no-restricted-imports",
    "no-restricted-imports",
  ]);
  expect(await errors("src/components/x.tsx", 'import "@/app/page"; import { prisma } from "@/lib/db"; export { prisma };')).toEqual([
    "no-restricted-imports",
    "no-restricted-imports",
  ]);
  expect(await errors("src/lib/jobs/err.ts", 'export const err = Object.assign(new Error("boom"), { code: "E" });')).toEqual([
    "no-restricted-syntax",
  ]);
});

it("keeps statically traceable OS paths out of production modules", async () => {
  const rule = "project/no-static-os-paths";
  const named = 'import { tmpdir as scratch } from "node:os"; export const dir = scratch();';
  expect(await errors("src/lib/runtime/work-dirs.ts", named)).toEqual([rule]);
  expect(await errors("src/app/api/files/route.ts", 'import { homedir } from "os"; export const dir = homedir();')).toEqual([rule]);
  expect(await errors("src/components/card.tsx", 'import * as sys from "node:os"; export const info = sys.userInfo();')).toEqual([rule]);
  expect(await errors("src/lib/type-guards.ts", 'import host from "os"; export const dir = host.tmpdir();')).toEqual([rule]);
  expect(await errors("src/entry.cjs", 'const { tmpdir } = require("os"); tmpdir();')).toContain(rule);
  expect(await errors("src/lib/docker/identity.ts", 'import os from "node:os"; export const name = os.hostname();')).toEqual([]);
  for (const file of [
    "src/lib/runtime/platform-paths.ts", "src/server.ts", "src/worker.ts", "src/ssh-ws-proxy.ts",
    "src/ssh-ws-proxy/gateway.ts", "src/test/setup.ts", "src/lib/runtime/__tests__/scratch.test.ts",
  ]) {
    expect(await errors(file, named), file).toEqual([]);
  }
});

// Each case runs the real checker two to five times, every run a Node start, tsx and a TypeScript program over the
// fixture repository: seconds apiece on a busy machine, more than the default per-test budget in all.
describe.skipIf(!existsSync(tsxCli))("arch:check gate", { timeout: 90_000 }, () => {
  let root: string;
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [tsxCli, path.join(repo, "scripts", "arch-check.ts"), ...args], { cwd: root, encoding: "utf8" });

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "vch-arch-gate-"));
    mkdirSync(path.join(root, "scripts"));
    write("src/lib/db/index.ts", "export const prisma = {};\n");
    write("src/lib/servers/service.ts", 'import { prisma } from "@/lib/db";\nexport const list = () => prisma;\n');
    write("src/app/servers/page.tsx", 'import { list } from "@/lib/servers/service";\nexport default function Page() { return list(); }\n');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("records a baseline and passes against it", () => {
    expect(run("--write-baseline").status).toBe(0);
    const check = run();
    expect(check.status, check.stdout + check.stderr).toBe(0);
    expect(check.stdout).toMatch(/arch:check ok/);
  });

  it("ratchets dynamic runtime cycles and keeps type-only cycles informational", () => {
    expect(run("--write-baseline").status).toBe(0);
    write("src/lib/servers/lazy.ts", 'import "./loader";');
    write("src/lib/servers/loader.ts", 'void import("./lazy");');
    write("src/lib/servers/model.ts", 'import "./dto"; import "./model.test";');
    write("src/lib/servers/dto.ts", 'import type { Model } from "./model";');
    write("src/lib/servers/model.test.ts", 'import "./model";');
    write("src/components/__tests__/view.tsx", 'import "@/app/servers/page";');
    const info = run("--verbose");
    expect(info.status, info.stdout + info.stderr).toBe(1);
    expect(info.stderr).toContain("cycles.dynamicRuntimeFileCycles: new: src/lib/servers/lazy.ts | src/lib/servers/loader.ts");
    expect(info.stdout).toContain("src/lib/servers/lazy.ts | src/lib/servers/loader.ts");
    expect(info.stdout).toContain("Type-only file cycles (informational): SCCs=1, files=2");
    expect(info.stdout).toContain("src/lib/servers/dto.ts | src/lib/servers/model.ts");

    write("src/lib/servers/loader.ts", "");
    expect(run().status).toBe(0);
    write("src/lib/servers/dto.ts", 'import { Model } from "./model";');
    const check = run();
    expect(check.status).toBe(1);
    expect(check.stderr).toContain("cycles.staticRuntimeFileCycles: new: src/lib/servers/dto.ts | src/lib/servers/model.ts");
  });

  it("checks tool comments without adding their imports, strings or line counts to production budgets", () => {
    expect(run("--write-baseline").status).toBe(0);
    const finding = ["TR", "123"].join("-");
    write("scripts/entry.mts", `const example = "// ${finding}";\n`.repeat(510));
    write("deploy/task.sh", `echo "# ${finding}"\n`);
    expect(run().status).toBe(0);
    for (const extension of ["ts", "mts", "mjs", "js"]) write(`scripts/example.${extension}`, `// ${finding}`);
    write("src/app/servers/page.test.ts", `// ${finding}`);
    write("deploy/task.sh", `echo ok # ${finding}\n`);
    const check = run();
    expect(check.status).toBe(1);
    expect(check.stderr).toContain("hygiene.auditComments: new: src/app/servers/page.test.ts");
    expect(check.stderr).toContain("hygiene.auditComments: new: deploy/task.sh");
    for (const extension of ["ts", "mts", "mjs", "js"]) {
      expect(check.stderr).toContain(`hygiene.auditComments: new: scripts/example.${extension}`);
    }
  });

  it("rejects a new static component even when exactly the same files were cyclic before", () => {
    write("src/lib/servers/a.ts", 'import "./b";');
    write("src/lib/servers/b.ts", 'import "./a";');
    write("src/lib/servers/c.ts", 'import "./d";');
    write("src/lib/servers/d.ts", 'import "./c";');
    expect(run("--write-baseline").status).toBe(0);
    write("src/lib/servers/b.ts", 'import "./c";');
    write("src/lib/servers/d.ts", 'import "./a";');
    const check = run("--write-baseline");
    expect(check.status).toBe(1);
    expect(check.stderr).toContain("cycles.staticRuntimeFileCycles: new: src/lib/servers/a.ts | src/lib/servers/b.ts | src/lib/servers/c.ts | src/lib/servers/d.ts");
  });

  it("rejects swapped component importers and locks in removal of the last app import", () => {
    write("src/components/old.tsx", 'import "@/app/servers/page";');
    expect(run("--write-baseline").status).toBe(0);
    write("src/components/old.tsx", "");
    write("src/components/nested/new.tsx", 'import "../../app/servers/page";');
    const swap = run("--write-baseline");
    expect(swap.status).toBe(1);
    expect(swap.stderr).toContain("layers.componentsImportsApp: new: src/components/nested/new.tsx");
    write("src/components/nested/new.tsx", "");
    expect(run("--write-baseline").status).toBe(0);
    write("src/components/old.tsx", 'import "@/app/servers/page";');
    const regression = run();
    expect(regression.status).toBe(1);
    expect(regression.stderr).toContain("layers.componentsImportsApp: new: src/components/old.tsx");
  });

  it("fails on a regression and refuses to raise the baseline over it", () => {
    expect(run("--write-baseline").status).toBe(0);
    write("src/app/users/page.tsx", 'import { prisma } from "@/lib/db";\nexport default function Page() { return prisma; }\n');
    const check = run();
    expect(check.status).toBe(1);
    expect(check.stderr).toMatch(/layers\.appImportsDb: new: src\/app\/users\/page\.tsx/);
    const raise = run("--write-baseline");
    expect(raise.status).toBe(1);
    expect(raise.stderr).toMatch(/Refusing to raise the baseline/);
  });

  it("fails while an improvement is not recorded in the baseline", () => {
    write("src/app/users/page.tsx", 'import { prisma } from "@/lib/db";\nexport default function Page() { return prisma; }\n');
    expect(run("--write-baseline").status).toBe(0);
    rmSync(path.join(root, "src/app/users/page.tsx"));
    const check = run();
    expect(check.status).toBe(1);
    expect(check.stderr).toMatch(/baseline is stale[\s\S]*gone: src\/app\/users\/page\.tsx/);
  });

  it("records a responsibility split and caps its oversized remainder at the new length", () => {
    const lines = (count: number) => "doWork();\n".repeat(count);
    write("src/lib/servers/service.ts", lines(1500));
    expect(run("--write-baseline").status).toBe(0);
    write("src/lib/servers/service.ts", lines(450));
    write("src/lib/servers/queries.ts", lines(600));
    write("src/lib/servers/commands.ts", lines(400));
    expect(run().stderr).toMatch(/baseline is stale[\s\S]*total oversized LOC: 1500 -> 600/);
    expect(run("--write-baseline").status).toBe(0);
    expect(run().status).toBe(0);
    write("src/lib/servers/queries.ts", lines(601));
    const growth = run("--write-baseline");
    expect(growth.status).toBe(1);
    expect(growth.stderr).toContain("src/lib/servers/queries.ts: 600 -> 601");
  });
});
