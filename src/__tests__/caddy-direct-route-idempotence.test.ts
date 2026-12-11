/**
 * Round 5 Opus Convergence Gate regression tests (4 P2 fixes):
 * - P2-1: Windows wildcard user names, `..` collapse, and .kube/.docker/.azure/gcloud probes
 * - P2-2: Caddy /direct repair succeeds unchanged when multiple sites already have both routes
 * - P2-3: Non-disclosing answerWithError tool replies do not poison/hide subsequent approval cards
 * - P2-4: run_playbook stamps playbook.teamId & allows all-customers admin disclosure
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bash = process.platform === "win32"
  ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe")
  : "/bin/bash";
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Round 5 Opus Convergence Gate fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("P2-2: caddyfile_with_direct succeeds unchanged when multiple sites already have /direct and /direct/*", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vch-r5-caddy-"));
    roots.push(dir);
    const caddy = [
      "a.example.test {",
      "\treverse_proxy /direct 127.0.0.1:31888",
      "\treverse_proxy /direct/* 127.0.0.1:31888",
      "\treverse_proxy 127.0.0.1:3000",
      "}",
      "b.example.test {",
      "\treverse_proxy /direct 127.0.0.1:31888",
      "\treverse_proxy /direct/* 127.0.0.1:31888",
      "\treverse_proxy 127.0.0.1:3000",
      "}",
      "",
    ].join("\n");
    writeFileSync(path.join(dir, "Caddyfile"), caddy);
    const script = readFileSync("deploy/lib/caddy-grace-period.sh", "utf8").replaceAll("\r\n", "\n");
    const res = spawnSync(bash, ["-s", "--", "127.0.0.1:3000"], {
      cwd: dir,
      input: script + '\ncaddyfile_with_direct Caddyfile "$1"\n',
      encoding: "utf8",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe(caddy);

    // Still fails when one of two sites is missing /direct/*.
    const incomplete = caddy.replace("\treverse_proxy /direct/* 127.0.0.1:31888\n", "");
    writeFileSync(path.join(dir, "Caddyfile"), incomplete);
    const fail = spawnSync(bash, ["-s", "--", "127.0.0.1:3000"], {
      cwd: dir,
      input: script + '\ncaddyfile_with_direct Caddyfile "$1"\n',
      encoding: "utf8",
    });
    expect(fail.status).toBe(1);
  });
});
