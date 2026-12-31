import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The production image and the install archives run the same custom server,
// background processes, release migration and one-off administration commands.
export function runtimeAssets(scripts) {
  const tools = Object.values(scripts).flatMap(command =>
    /^node scripts\/run-tool\.mjs ([\w-]+)(?:\s|$)/.exec(command)?.[1] ?? []);
  const bundles = new Set([
    "server", "worker", "ssh-ws-proxy", "seed", "seal-stored-secrets", "upload-recovery-backup", ...tools,
  ]);
  return [
    ".next/BUILD_ID", ".next/vch-release.json", "node_modules/.prisma/client/index.js", "node_modules/next/package.json",
    "node_modules/@prisma/client/package.json", "node_modules/prisma/build/index.js",
    "prisma/schema.prisma", "prisma.config.ts", "src/generated/route-catalog.json",
    "deploy/check-upgrade-migrations.mjs", "scripts/release-migrate.mjs",
    "scripts/check-app-ready.mjs", "scripts/check-ssh-gateway.mjs", "scripts/backup.mjs", "scripts/restore.mjs",
    "scripts/run-tool.mjs", "scripts/restore-drill.mjs", "scripts/lib/restore-drill.mjs",
    "scripts/lib/check-restored-services.mjs",
    ...Array.from(bundles, name => `dist/${name}.js`),
  ];
}

export function verifyRuntimeAssets(root, build = root) {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  for (const file of runtimeAssets(scripts)) {
    const base = /^(?:\.next|dist|node_modules)\//.test(file) ? build : root;
    const stat = statSync(join(base, file), { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error(`Missing release artifact: ${file}`);
  }
  for (const dir of [".next/server", ".next/static"]) {
    if (!readdirSync(join(build, dir)).length) throw new Error(`Empty Next.js output: ${dir}`);
  }
  const migrations = join(root, "prisma/migrations");
  const hasMigration = readdirSync(migrations).some(name =>
    statSync(join(migrations, name, "migration.sql"), { throwIfNoEntry: false })?.size);
  if (!hasMigration) throw new Error("Missing Prisma migrations");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyRuntimeAssets(process.argv[2] ?? process.cwd(), process.argv[3]);
}
