// @vitest-environment node
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRemoteBackupCommand } from "../vps-backup-presets";
afterEach(() => vi.unstubAllEnvs());

describe("AW6 restore and retention boundaries", () => {
  it("S6-P1-4: archives the daemon-selected volumes and refuses a changed inventory", () => {
    const cmd = buildRemoteBackupCommand("docker-volumes", "archive.tar.gz");
    const sh = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
    const program = `set -eu
      root=$(mktemp -d); trap 'rm -rf "$root"' EXIT; export root; cd "$root"
      mkdir -p "$root/relocated/first" "$root/relocated/second"; printf hello > "$root/relocated/second/data"
      docker() {
        case "$1 $2" in
          'volume ls') printf 'first\\nsecond\\n'; if test -e "$root/changed"; then echo extra; fi;;
          'volume inspect') printf '["%s","%s/relocated/%s"]\\n' "\${!#}" "$root" "\${!#}";;
          'run --rm') for arg in "$@"; do case "$arg" in type=volume,src=*) n=\${arg#*src=}; n=\${n%%,*};; esac; done
            tar cf - -C "$root/relocated/$n" .; if test "$CHANGE" = 1; then touch "$root/changed"; fi;;
          *) return 1;; esac
      }
      export archive="$root/test.tar.gz"
      ( ${cmd.replaceAll("'archive.tar.gz'", '"$archive"')} )
      tar xzf "$archive" -C "$root" volumes/second.tar; tar xOf "$root/volumes/second.tar" ./data`;
    const run = (change: string) => spawnSync(sh, ["-c", program], { encoding: "utf8", env: { ...process.env, CHANGE: change } });
    const ok = run("0"); expect(ok.status, ok.stderr).toBe(0); expect(ok.stdout).toMatch(/VCH_VOLUME_ARCHIVE_SHA256 [a-f0-9]{64}\s+hello/);
    expect(run("1").status).not.toBe(0);
  });
});
