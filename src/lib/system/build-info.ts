import { readFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@/lib/type-guards";

/** A source tree may already point at the next release while the old build is serving. */
export async function runningBuildLabel(root = process.cwd()) {
  const info = await readFile(path.join(root, ".next", "vch-release.json"), "utf8")
    .then(text => JSON.parse(text) as unknown).catch(() => null);
  if (!isRecord(info) || typeof info.version !== "string" || typeof info.buildId !== "string") return null;
  const revision = typeof info.commit === "string" ? info.commit.slice(0, 12) : info.buildId;
  return `VControlHub v${info.version} · ${revision}`;
}
