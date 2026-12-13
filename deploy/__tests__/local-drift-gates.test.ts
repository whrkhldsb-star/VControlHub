// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const gitBash = join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe");
const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";

it("checks out every byte-compared snapshot with LF even when core.autocrlf is enabled", async () => {
  const attributes = (await readFile(".gitattributes", "utf8")).split(/\r?\n/);
  for (const path of ["src/generated/route-catalog.json", "docs/accessibility-audit.json", "README.md"]) {
    expect(attributes).toContain(`/${path} text eol=lf`);
  }
});

it("each stale snapshot stops the fast gate before regeneration and leaves the stale bytes intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-drift-"));
  const run = (bin: string, args: string[]) => {
    const result = spawnSync(bin, args, { cwd: root, encoding: "utf8", timeout: 30_000 });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  };
  try {
    for (const dir of ["docs", "src/generated", "scripts/lib", "prisma", "src/app/api/sample", "src/components", "src/lib/auth", "src/lib/quick-service", "src/lib/i18n/dictionaries"]) {
      await mkdir(join(root, dir), { recursive: true });
    }
    await symlink(resolve("node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    for (const file of ["ci-local.sh", "accessibility-audit.ts", "build-route-catalog.ts", "readme-metrics.ts", "lib/route-method-permissions.ts"]) {
      await copyFile(resolve("scripts", file), join(root, "scripts", file));
    }
    const { scripts } = JSON.parse(await readFile("package.json", "utf8")) as { scripts: Record<string, string> };
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: Object.fromEntries(
      ["route:catalog", "a11y:audit", "docs:check", "readme:metrics"].map(key => [key, scripts[key]])) }));
    await writeFile(join(root, "src/components/nav-items.ts"), "export const mainNavItems = [], mobileNavItems = [], systemNavItems = [];\n");
    await writeFile(join(root, "src/lib/auth/rbac.ts"), "export const PERMISSIONS = [];\n");
    await writeFile(join(root, "src/app/api/sample/route.ts"), "export async function GET() { return Response.json({}); }\n");
    await writeFile(join(root, "src/app/page.tsx"), "export default function Page() { return <p>Hello</p>; }\n");
    await writeFile(join(root, "prisma/schema.prisma"), "");
    const fixtures = [
      ["src/generated/route-catalog.json", "{}\n", /stale .*route-catalog\.json/i, "build-route-catalog.ts"],
      ["docs/accessibility-audit.json", "{}\n", /Accessibility snapshot is stale/, "accessibility-audit.ts"],
      ["README.md", "<!-- README_METRICS_START -->\nstale\n<!-- README_METRICS_END -->\n", /README metrics are stale/, null],
    ] as const;
    for (const [file, stale, diagnostic, generator] of fixtures) {
      const snapshot = join(root, file);
      await writeFile(snapshot, stale);
      const result = run(bash, ["scripts/ci-local.sh"]);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toMatch(diagnostic);
      expect(result.output).not.toMatch(/==> (toolchain security regression|prisma generate|build)/);
      expect(await readFile(snapshot)).toEqual(Buffer.from(stale));
      // Repair only the temporary fixture so the next check gets its turn.
      if (generator) {
        const generated = run(process.execPath, [require.resolve("tsx/cli"), join(root, "scripts", generator)]);
        expect(generated.status, generated.output).toBe(0);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 100_000);
