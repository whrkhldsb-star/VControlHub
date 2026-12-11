// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * `npm run arch:check` is a gate: against a fixture tree it records a baseline,
 * passes at that baseline, fails on a regression, refuses to raise the baseline
 * over that regression, and fails while an improvement is left unrecorded.
 */
const repo = path.resolve(".");
// tsx through node itself: the node_modules/.bin shim is a .cmd on Windows.
const tsxCli = path.join(repo, "node_modules", "tsx", "dist", "cli.mjs");

describe.skipIf(!existsSync(tsxCli))("arch:check gate", () => {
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
    write("src/lib/db.ts", "export const prisma = {};\n");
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
});
