import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// git archive substitutes the commit before .git is left behind.
const archived = "$Format:%H$";
const isCommit = value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);

export function buildCommit(root, env, archive = archived) {
  if (isCommit(archive)) return archive;
  // Do not pick up an unrelated parent checkout when building a source package.
  if (existsSync(path.join(root, ".git"))) {
    const head = execFileSync("git", ["-C", root, "rev-parse", "--verify", "HEAD"], { encoding: "utf8" }).trim();
    if (isCommit(head)) return head;
  }
  const supplied = env.VCH_BUILD_COMMIT?.trim();
  if (supplied && !isCommit(supplied)) throw new Error("VCH_BUILD_COMMIT must be a full Git commit ID");
  return supplied || null;
}

export function recordBuild(root, env, archive = archived) {
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const buildId = readFileSync(path.join(root, ".next", "BUILD_ID"), "utf8").trim();
  if (!version || !buildId) throw new Error("Incomplete production build");
  const info = { version, commit: buildCommit(root, env, archive), buildId };
  writeFileSync(path.join(root, ".next", "vch-release.json"), JSON.stringify(info) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  recordBuild(process.cwd(), process.env);
}
