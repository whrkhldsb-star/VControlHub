// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildMirrorRosterCommand, buildRsyncCommand, buildSyncGateScript, buildTarSyncCommand, createSyncReceiverLease, retireSyncReceiverLease } from "../service-commands";
import { readMirrorRoster } from "../mirror-directories";
import { buildAuthorizedKeysGateOption } from "../one-time-key";

const win = process.platform === "win32";
const bash = win ? join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "/bin/sh";
// The fixture runs both receivers against real directories. Use the real rsync protocol when
// available; otherwise a transport double still exercises the generated publication scripts.
describe.skipIf(!existsSync(bash) || process.platform === "darwin")("mirror publication on real directories", () => {
  for (const auth of ["one-time-key", "credential"] as const) for (const mode of ["tar", "rsync"] as const) {
    it.each(["source vanishes", "target changes", "interrupted commit", "healthy"] as const)(`${auth} ${mode}: %s`, race => {
      const root = mkdtempSync(join(tmpdir(), "mirror-publish-"));
      try {
        for (const d of ["src", "dst", "bin"]) mkdirSync(join(root, d));
        // Expand any 8.3 names before converting the drive: Git Bash's /tmp mount varies between processes.
        const nativeRoot = realpathSync.native(root);
        const physical = win ? nativeRoot.replaceAll("\\", "/").replace(/^([a-z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`) : nativeRoot;
        const src = physical + "/src", dst = physical + "/dst";
        for (const dir of ["src", "dst"]) {
          writeFileSync(join(root, dir, "keep"), dir === "dst" ? "last copy" : "new bytes");
          mkdirSync(join(root, dir, "folder with space")); writeFileSync(join(root, dir, "folder with space", "nested"), dir);
        }
        const run = (script: string, env = process.env) => spawnSync(bash, ["-c", script], { cwd: root, env, encoding: "utf8", timeout: 20_000 });
        const roster = (dir: string) => {
          const result = run(buildMirrorRosterCommand(dir, ""));
          expect(result.status, result.stderr).toBe(0);
          return readMirrorRoster(result.stdout);
        };
        const from = roster(src), to = roster(dst);
        expect(from.entries).toEqual(to.entries); // zero approved deletions
        const proof = { sourceRoster: from.digest, sourceManifest: from.manifest, targetRoster: to.digest, displacedRoster: to.displaced };
        const receiverLease = process.platform === "linux" ? physical + "/lease" : undefined;
        if (receiverLease) expect(run(createSyncReceiverLease(receiverLease)).status).toBe(0);
        const common = { ...proof, receiverLease, sourcePath: src, targetPath: dst, targetUser: "fixture", targetHost: "fixture.invalid", targetPort: 22, confined: true, jobId: "race" };
        if (auth === "one-time-key") {
          const option = buildAuthorizedKeysGateOption(buildSyncGateScript({ ...common, mode, allowDelete: true }), new Date(Date.now() + 60_000));
          expect(Buffer.byteLength(option)).toBeLessThan(8192 - 512); // room for the key, marker and restrictions
          writeFileSync(join(root, "gate"), option.slice('command="'.length, -1).replace(/\\"/g, '"'));
        }
        const bin = (name: string, body: string) => writeFileSync(join(root, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        bin("ssh", `while [ "$#" -gt 0 ]; do case "$1" in *fixture.invalid) shift; break ;; esac; shift; done
if [ "$AUTH" = one-time-key ]; then export SSH_ORIGINAL_COMMAND="$*"; exec sh "$ROOT/gate"; fi
exec sh -c "$*"`);
        // Model a previous partial commit at the point between receive and commit. These
        // markers may be all an operator has to restore the original; abort must retain them.
        const afterReceive = `case "$RACE" in
  'target changes') echo other > "$ROOT/dst/late" ;;
  'interrupted commit') for d in .vch-sync-prev-race .vch-sync-stage-race.ledger; do mkdir -- "$ROOT/dst/$d" && echo recovery > "$ROOT/dst/$d/record" || exit 1; done ;;
esac`;
        bin("tar", `if [ "$1" = cf ] && [ "$RACE" = 'source vanishes' ]; then rm -- "$ROOT/src/keep" || exit 1; fi
"$REAL_TAR" "$@" || exit 1
if [ "$1" = xf ]; then ${afterReceive}; fi`);
        bin("rsync", `if [ "$1" != --server ]; then
  if [ "$RACE" = 'source vanishes' ]; then rm -- "$ROOT/src/keep" || exit 1; fi
  if [ -n "$REAL_RSYNC" ]; then exec "$REAL_RSYNC" "$@"; fi
  receiver=rsync
  for arg do case "$arg" in --delete*) exit 33 ;; --rsync-path=*) receiver=\${arg#--rsync-path=} ;; esac; done
  exec ssh fixture.invalid "$receiver --server -r . ./"
fi
[ ! . -ef "$ROOT/dst" ] || exit 34
if [ -n "$REAL_RSYNC" ]; then "$REAL_RSYNC" "$@" || exit 1; else cp -a -- "$ROOT/src/." . || exit 1; fi
${afterReceive}`);
        const command = mode === "rsync" ? buildRsyncCommand({ ...common, auth, flags: ["-a", "--delete"] })
          : buildTarSyncCommand({ ...common, auth, deleteOrphans: true });
        // SSH sends the command as a byte stream. Passing it as bash.exe's -c argument can
        // truncate a long credential-mode script on Windows before the shell even parses it.
        writeFileSync(join(root, "transfer.sh"), `export PATH="$ROOT/bin:$PATH"
fixture_ssh=$(command -v ssh)
[ "$fixture_ssh" = "$ROOT/bin/ssh" ] || { echo "Expected $ROOT/bin/ssh, found $fixture_ssh" >&2; exit 125; }
${command}\n`);
        const result = spawnSync(bash, ["transfer.sh"], { cwd: root, encoding: "utf8", timeout: 20_000,
          env: { ...process.env, AUTH: auth, RACE: race, ROOT: physical,
            REAL_TAR: run("command -v tar").stdout.trim(), REAL_RSYNC: run("command -v rsync").stdout.trim() } });
        const message = result.stderr + result.stdout;
        expect(result.status, message).not.toBe(125);
        if (race === "healthy") {
          expect(result.status, message).toBe(0); expect(readFileSync(join(root, "dst/keep"), "utf8")).toBe("new bytes");
        } else {
          expect(result.status, message).not.toBe(0); expect(message).toContain("Mirror inventory changed");
          expect(readFileSync(join(root, "dst/keep"), "utf8")).toBe("last copy");
        }
        const kept = ["folder with space", "keep"];
        expect(readFileSync(join(root, "dst/folder with space/nested"), "utf8")).toBe(race === "healthy" ? "src" : "dst");
        if (race === "interrupted commit") {
          kept.push(".vch-sync-prev-race", ".vch-sync-stage-race.ledger", ".vch-sync-stage-race");
          for (const d of [".vch-sync-prev-race", ".vch-sync-stage-race.ledger"]) expect(readFileSync(join(root, "dst", d, "record"), "utf8").trim()).toBe("recovery");
        } else if (race === "target changes") kept.push("late");
        expect(readdirSync(join(root, "dst")).sort()).toEqual(kept.sort());
        if (receiverLease) expect(run(retireSyncReceiverLease(receiverLease)).status).toBe(0);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 30_000);
  }
});
