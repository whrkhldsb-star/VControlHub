import { dockerExec, type QuickServiceTarget } from "./docker-cli";

// Run on the daemon's filesystem, also when the Hub itself runs inside a container.
// The fixed multi-architecture BusyBox image only performs metadata checks, with no network or capabilities.
const CHECK_IMAGE = "busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec";
const CHECK_MOUNTS = `set -eu
for source do
  current=/host
  remaining=\${source#/}
  while [ -n "$remaining" ]; do
    [ -d "$current" ] && [ -x "$current" ] || exit 1
    owner=$(stat -c %u "$current")
    mode=$(stat -c %a "$current")
    [ "$owner" = 0 ] && [ $((0$mode & 022)) -eq 0 ] || exit 1
    component=\${remaining%%/*}
    if [ "$component" = "$remaining" ]; then remaining=; else remaining=\${remaining#*/}; fi
    current="$current/$component"
    [ ! -L "$current" ] || exit 1
    # Docker creates missing components as root beneath this protected parent.
    [ -e "$current" ] || break
  done
done`;

export async function verifyDockerMounts(target: QuickServiceTarget, sources: string[]) {
  if (!sources.length) return;
  await dockerExec(target, ["run", "--rm", "--network=none", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--mount", "type=bind,src=/,dst=/host,readonly",
    CHECK_IMAGE, "sh", "-c", CHECK_MOUNTS, "verify-mounts", ...new Set(sources)], 60_000);
}

// One line per path, in order: "<device> <inode> <type>" (lstat semantics) or "missing".
const STAT_PATHS = `for source do
  if [ -e "/host$source" ] || [ -L "/host$source" ]; then
    stat -c '%d %i %F' "/host$source" || exit 1
  else
    echo missing
  fi
done`;

/** A path as the Docker daemon's host sees it: device and inode numbers (decimal) and file type. */
export type DockerHostPathIdentity = { device: string; inode: string; type: string };

/**
 * Identify each path on the Docker daemon's own filesystem (null: it does not exist there), with the same read-only,
 * network-less helper container as {@link verifyDockerMounts}. VControlHub compares it with what it sees at the same
 * path before deleting a service's data there.
 */
export async function statDockerHostPaths(target: QuickServiceTarget, sources: string[]): Promise<Array<DockerHostPathIdentity | null>> {
  if (!sources.length) return [];
  const output = await dockerExec(target, ["run", "--rm", "--network=none", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--mount", "type=bind,src=/,dst=/host,readonly",
    CHECK_IMAGE, "sh", "-c", STAT_PATHS, "stat-paths", ...sources], 60_000);
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== sources.length) throw new Error(`unexpected answer for ${sources.length} path(s)`);
  return lines.map((line) => {
    if (line === "missing") return null;
    const match = /^(\d+) (\d+) (.+)$/.exec(line);
    if (!match) throw new Error("unexpected stat output");
    return { device: match[1]!, inode: match[2]!, type: match[3]! };
  });
}
