import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { releaseNotes } from "./release-notes.mjs";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const packageJson = readJson("../package.json");
const packageLock = readJson("../package-lock.json");
const version = packageJson.version;
const args = process.argv.slice(2);
const tag = args.find(arg => arg !== "--check-migrations") ?? process.env.GITHUB_REF_NAME;
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

if (typeof version !== "string" || !semver.test(version)) {
  throw new Error(`package.json has an invalid SemVer version: ${String(version)}`);
}
if (packageLock.version !== version || packageLock.packages?.[""]?.version !== version) {
  throw new Error("package.json and package-lock.json versions do not match");
}
if (tag && tag !== `v${version}`) {
  throw new Error(`release tag ${tag} does not match package version v${version}`);
}

const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
const notes = releaseNotes(changelog, version);

function checkMigrationTable(file, section, expected) {
  const listed = Array.from(section.matchAll(/^\|\s*`(\d{14}_[^`]+)`\s*\|/gm), match => match[1]);
  const missing = expected.filter(name => !listed.includes(name));
  const unexpected = listed.filter((name, index) => !expected.includes(name) || listed.indexOf(name) !== index);
  if (missing.length || unexpected.length) {
    throw new Error(`${file} migration table for ${version}: missing [${missing.join(", ")}], unexpected or repeated [${unexpected.join(", ")}]`);
  }
}

// The release checkout has all tags. Source archives can still run the plain version check without Git.
if (args.includes("--check-migrations")) {
  const versions = Array.from(changelog.matchAll(/^## \[([^\]]+)\] /gm), match => match[1]);
  const previous = versions.slice(versions.indexOf(version) + 1).find(value => /^\d+\.\d+\.\d+$/.test(value));
  if (!previous) throw new Error(`CHANGELOG.md has no previous stable version for ${version}`);

  const root = new URL("../", import.meta.url);
  const tree = execFileSync("git", ["ls-tree", "-d", "--name-only", `refs/tags/v${previous}:prisma/migrations`], {
    cwd: root, encoding: "utf8",
  });
  const shipped = new Set(tree.split(/\r?\n/));
  const added = readdirSync(new URL("prisma/migrations/", root), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !shipped.has(entry.name))
    .map(entry => entry.name);
  const guide = readFileSync(new URL("deploy/README.md", root), "utf8").replaceAll("\r\n", "\n");
  const upgrade = guide.split(/^### /m).find(section => section.startsWith(`从 ${previous} 升级到 ${version}\n`));
  checkMigrationTable("CHANGELOG.md", notes, added);
  checkMigrationTable("deploy/README.md", upgrade ?? "", added);
  console.log(`release-migrations-ok from=v${previous} to=v${version} count=${added.length}`);
}

console.log(`release-version-ok version=${version}${tag ? ` tag=${tag}` : ""}`);
