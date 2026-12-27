import { readFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@/lib/type-guards";

/** A source tree may already point at the next release while the old build is serving. */
export async function runningBuildLabel(root = process.cwd()) {
  const [info, buildId] = await Promise.all([
    readFile(path.join(root, ".next", "vch-release.json"), "utf8").then(text => JSON.parse(text) as unknown).catch(() => null),
    readFile(path.join(root, ".next", "BUILD_ID"), "utf8").then(text => text.trim()).catch(() => null),
  ]);
  if (!buildId || !isRecord(info) || info.buildId !== buildId || typeof info.version !== "string" || !info.version) return null;
  const revision = typeof info.commit === "string" && /^(?:[\da-f]{40}|[\da-f]{64})$/i.test(info.commit) ? info.commit.slice(0, 12) : buildId;
  return `VControlHub v${info.version} · ${revision}`;
}
