// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "/bin/bash";
const roots: string[] = [];
const script = (name: string) => readFileSync(name, "utf8").replaceAll("\r\n", "\n");
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "vch-r4-"));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("installed smoke settings", () => {
  const smoke = script("deploy/smoke-test.sh");
  it.each([["cli", "exported", "cli"], ["", "exported", "exported"], ["", "", "installed"]] as const)("probes the units selected by arg=%s and env=%s", (arg, override, expected) => {
    const dir = fixture();
    mkdirSync(path.join(dir, "lib"));
    writeFileSync(path.join(dir, "lib/listen-address.sh"), script("deploy/lib/listen-address.sh"));
    writeFileSync(path.join(dir, "lib/common.sh"), script("deploy/lib/common.sh"));
    writeFileSync(path.join(dir, "smoke.sh"), smoke);
    writeFileSync(path.join(dir, ".env.runtime"), "APP_SLUG=brand\nSERVICE_PREFIX=installed\nSSH_WS_SECRET=fixture\nSSH_WS_ALLOWED_ORIGINS=https://example.test\n");
    const result = spawnSync(bash, ["-s", "--", arg], { cwd: dir, encoding: "utf8", input: `
      export APP_DIR=. SERVICE_PREFIX=${override} SMOKE_SCOPE=systemd APP_USER=root
      unset ENV_FILE NEXT_PORT NEXT_HOST SSH_WS_PORT SSH_WS_HOST
      curl() { printf 200; }; env() { return 0; }
      ss() { printf 'LISTEN 0 128 127.0.0.1:%s *:*\\n' 3000 3001; }
      systemctl() { echo "$*" >> unit-log; }
      source ./smoke.sh example.test "$1"` });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const log = readFileSync(path.join(dir, "unit-log"), "utf8");
    for (const role of ["next", "worker", "ssh-ws"]) expect(log).toContain(`is-active -- ${expected}-${role}`);
    expect(log).not.toContain("brand-");
  });
  it.each([
    ["127.255.10.2", true], ["[::1]", true], ["::1", true], ["[::ffff:127.1.2.3]", true],
    ["0.0.0.0", false], ["*", false], ["::", false], ["[::]", false], ["192.0.2.1", false], ["[2001:db8::2]", false], ["[::ffff:192.0.2.1]", false],
  ] as const)("checks all sockets on the Next port when an additional socket binds %s", (host, safe) => {
    const check = smoke.match(/no_public_listener\(\) \{[^]*?\n\}/)![0];
    const result = spawnSync(bash, ["-s"], { encoding: "utf8", input: `set -o pipefail\nNEXT_PORT=4210\nss() { [ "$*" = '-H -lnt' ] || return 1; printf 'LISTEN 0 128 %s 0.0.0.0:*\\n' '127.0.0.1:4210' '[::]:42101' '${host}:4210'; }\n${check}\nno_public_listener` });
    expect(result.status, result.stderr).toBe(safe ? 0 : 1);
  });
});
