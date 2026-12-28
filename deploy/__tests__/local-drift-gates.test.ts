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
  for (const path of ["src/generated/route-catalog.json", "README.md"]) {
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
    for (const dir of ["scripts", "prisma", "src/app/api/sample", "src/components"]) {
      await mkdir(join(root, dir), { recursive: true });
    }
    // The generators read their real helpers and permission definitions. Keep all writable outputs in the fixture.
    const libraries = ["node_modules", "scripts/lib", "src/lib"];
    for (const dir of libraries) {
      await symlink(resolve(dir), join(root, dir), process.platform === "win32" ? "junction" : "dir");
    }
    await copyFile("tsconfig.json", join(root, "tsconfig.json"));
    // indentation.ts enumerates source files through Git, including untracked files.
    const init = run("git", ["init", "--quiet"]);
    expect(init.status, init.output).toBe(0);
    await writeFile(join(root, ".gitignore"), libraries.join("\n") + "\n");
    for (const file of ["ci-local.sh", "check-static.mjs", "indentation.ts", "accessibility-audit.ts", "build-route-catalog.ts", "readme-metrics.ts"]) {
      await copyFile(resolve("scripts", file), join(root, "scripts", file));
    }
    const { scripts } = JSON.parse(await readFile("package.json", "utf8")) as { scripts: Record<string, string> };
    // The checks under test are the real ones; the others have nothing to look at here and pass.
    const real = ["check:static", "route:catalog", "a11y:audit", "docs:check", "readme:metrics"];
    const others = ["route:verify", "arch:check", "api-copy:audit", "i18n:key-check", "i18n:compile", "guide:check"];
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: Object.fromEntries(
      [...real.map(key => [key, scripts[key]]), ...others.map(key => [key, "node -e 0 --"])]) }));
    await writeFile(join(root, "src/components/nav-items.ts"), "export const mainNavItems = [], mobileNavItems = [], systemNavItems = [];\n");
    await writeFile(join(root, "src/app/api/sample/route.ts"), "export async function GET() { return Response.json({}); }\n");
    await writeFile(join(root, "src/app/page.tsx"), "export default function Page() { return <p>Hello</p>; }\n");
    await writeFile(join(root, "prisma/schema.prisma"), 'datasource db {\n  provider = "postgresql"\n}\n');
    const staleReadme = "<!-- README_METRICS_START -->\nstale\n<!-- README_METRICS_END -->\n";
    await writeFile(join(root, "README.md"), staleReadme);
    for (const generator of ["build-route-catalog.ts", "readme-metrics.ts"]) {
      const generated = run(process.execPath, [require.resolve("tsx/cli"), join(root, "scripts", generator), "--write"]);
      expect(generated.status, generated.output).toBe(0);
    }
    const fixtures = [
      ["src/generated/route-catalog.json", "{}\n", "route catalog", /stale .*route-catalog\.json/i],
      ["README.md", staleReadme, "documents and guide", /README metrics are stale/],
    ] as const;
    for (const [file, stale, gate, diagnostic] of fixtures) {
      const snapshot = join(root, file);
      const current = await readFile(snapshot);
      await writeFile(snapshot, stale);
      const result = run(bash, ["scripts/ci-local.sh"]);
      expect(result.status, result.output).toBe(1);
      expect(result.output.match(/^FAILED .+$/gm), result.output).toEqual([`FAILED ${gate}`]);
      expect(result.output).toMatch(diagnostic);
      expect(result.output).not.toMatch(/==> (toolchain security regression|prisma generate|build)/);
      expect(await readFile(snapshot)).toEqual(Buffer.from(stale));
      await writeFile(snapshot, current);
    }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); }
}, 100_000);
