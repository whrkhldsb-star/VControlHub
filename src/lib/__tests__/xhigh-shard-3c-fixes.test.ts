/**
 * Shard 3c regressions (Gemini + Claude xhigh joint findings).
 *
 * 1. P1 Hub-wide Event-Loop ReDoS in classifyCommandRisk / commandMentionsSensitivePath
 *    (reachable by any user with `command:create` via POST /api/commands/preview):
 *    - `rm -rf rf rf ... x` (exponential 2^n backtracking on `-(?:[a-zA-Z]*[rf][a-zA-Z]*\s+)*`)
 *    - `Remove-Item -Recurse -Recurse ...` (cubic/quadratic nested `[^;&|\n]*`)
 *    - Repeated glob words (`*e*e*e*...*z`) and 10 KB raw non-dot tokens
 *    - Repeated statement heads (`dd `, `iptables `, `top `, `curl `, `tar `, `find `)
 * 2. P2 Windows destructive classification fix: trailing `\b` previously prevented
 *    `Remove-Item -Recurse C:\`, `Remove-Item -Recurse C:\*`, and `rd /s /q C:\`
 *    from matching `critical.windows_destructive`.
 * 3. P2 Cache-Control: no-store on GET /api/agent/v1/bootstrap (embeds live Bearer token).
 */
import { describe, expect, it, vi } from "vitest";

const bootstrapMocks = vi.hoisted(() => ({
  withRateLimit: vi.fn(async () => ({ allowed: true, retryAfterMs: 0 })),
  authenticateServerAgent: vi.fn(async () => ({ id: "srv-win-1", operatingSystem: "WINDOWS" })),
  buildWindowsAgentInstaller: vi.fn((hubUrl: string, token: string) => `# installer ${hubUrl} ${token}`),
}));

vi.mock("@/lib/http/rate-limit-presets", () => ({
  AGENT_POLL_LIMIT: { limit: 120, windowMs: 60_000 },
  withRateLimit: bootstrapMocks.withRateLimit,
}));

vi.mock("@/lib/server/agent-service", () => ({
  authenticateServerAgent: bootstrapMocks.authenticateServerAgent,
  buildWindowsAgentInstaller: bootstrapMocks.buildWindowsAgentInstaller,
}));

vi.mock("@/lib/config/env", () => ({
  config: { app: { baseUrl: "https://hub.example.com" } },
}));

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
import { GET as getAgentBootstrap } from "@/app/api/agent/v1/bootstrap/route";

function timedMs(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

describe("command risk classifier & sensitive-path ReDoS resistance", () => {
  it("stays fast on exponential rm -rf backtracking payloads (formerly hung >20s)", () => {
    const payload = `rm -${"rf ".repeat(3_000)}safe-target`;
    const elapsed = timedMs(() => {
      const res = classifyCommandRisk(payload, "LINUX");
      expect(res.level).toBe("high");
      expect(res.denylisted).toBe(false);
    });
    expect(elapsed).toBeLessThan(500);

    // Still catches real destructive rm variants including multi-flag and --no-preserve-root.
    for (const bad of [
      "rm -rf /",
      "sudo rm -r -f /etc/*",
      "rm -v -r --no-preserve-root /",
      "rm -rf ~/*",
    ]) {
      const res = classifyCommandRisk(bad, "LINUX");
      expect(res.level, bad).toBe("critical");
      expect(res.denylisted, bad).toBe(true);
      expect(res.reasons, bad).toContain("critical.destructive_rm_root");
    }
    // Specific file under /etc is high (not critical root wipe).
    const specific = classifyCommandRisk("rm -rf /etc/foo.conf", "LINUX");
    expect(specific.denylisted).toBe(false);
    expect(specific.level).toBe("high");
  });

  it("stays fast on Remove-Item -Recurse and catches real Windows root wipes", () => {
    const payload = `Remove-Item ${"-Recurse ".repeat(1_000)}C:\\temp\\ok`;
    const elapsed = timedMs(() => {
      const res = classifyCommandRisk(payload, "WINDOWS");
      expect(res.level).toBe("high");
      expect(res.denylisted).toBe(false);
    });
    expect(elapsed).toBeLessThan(500);

    for (const bad of [
      "Remove-Item -Recurse C:\\",
      "Remove-Item -Force -Recurse C:\\*",
      "rd /s /q C:\\",
      "format C:",
      "diskpart",
    ]) {
      const res = classifyCommandRisk(bad, "WINDOWS");
      expect(res.level, bad).toBe("critical");
      expect(res.denylisted, bad).toBe(true);
      expect(res.reasons, bad).toContain("critical.windows_destructive");
    }
  });

  it("stays fast on repeated statement heads and interactive-top lookahead payloads", () => {
    const payloads = [
      "dd ".repeat(3_000),
      "iptables ".repeat(1_000),
      "crontab ".repeat(1_000),
      "curl ".repeat(2_000) + "| cat",
      "base64 -d ".repeat(1_000) + "| cat",
      "pwsh ".repeat(1_500) + "Get-Date",
      "top ".repeat(2_000),
      "top -b ".repeat(1_000) + "x",
      "find ".repeat(2_000) + "/var/log",
      "tar ".repeat(2_000) + "-tf a.tar",
      "git ".repeat(2_000) + "status",
      "tail ".repeat(2_000) + "/var/log/syslog",
    ];
    for (const payload of payloads) {
      const elapsed = timedMs(() => {
        classifyCommandRisk(payload, "LINUX");
      });
      expect(elapsed, payload.slice(0, 32)).toBeLessThan(500);
    }
    expect(classifyCommandRisk("top -b -n 1", "LINUX").level).toBe("low");
    expect(classifyCommandRisk("top", "LINUX").level).toBe("high");
    expect(classifyCommandRisk("top -b -n 1; top", "LINUX").level).toBe("high");
  });

  it("stays fast on adversarial glob words and 10 KB non-delimited tokens in sensitive-paths", () => {
    const adversarialGlobs = [
      `${"*e".repeat(60)}*z`,
      `/${"a*".repeat(40)}z`,
      `ls ${"*e*e*e*e*e*e*e*e*e*e*z ".repeat(400)}`,
      `echo ${"a".repeat(10_000)}`,
      `echo ${".a".repeat(5_000)}`,
    ];
    for (const cmd of adversarialGlobs) {
      const elapsed = timedMs(() => {
        expect(commandMentionsSensitivePath(cmd)).toBe(false);
      });
      expect(elapsed, cmd.slice(0, 32)).toBeLessThan(500);
    }

    // Positive sensitive-path detections remain intact (globs, quoting, Windows, dotfiles).
    expect(commandMentionsSensitivePath("cat /etc/shado?")).toBe(true);
    expect(commandMentionsSensitivePath("cat /etc/[s]hadow")).toBe(true);
    expect(commandMentionsSensitivePath("cat /root/.ss?/id_*")).toBe(true);
    expect(commandMentionsSensitivePath("cat /etc/'sh'adow")).toBe(true);
    expect(commandMentionsSensitivePath("cat --file=/etc/shadow")).toBe(true);
    expect(commandMentionsSensitivePath("cat .env.production")).toBe(true);
    expect(commandMentionsSensitivePath("cat foo(.ssh/id_rsa)")).toBe(true);
    expect(commandMentionsSensitivePath("type C:\\Windows\\System32\\config\\SAM")).toBe(true);
    // Benign log globs must not false-positive.
    expect(commandMentionsSensitivePath("cat /var/log/*.log")).toBe(false);
  });
});

describe("GET /api/agent/v1/bootstrap Cache-Control hardening", () => {
  it("sets Cache-Control: no-store on responses embedding the agent Bearer token", async () => {
    const res = await getAgentBootstrap(
      new Request("https://hub.example.com/api/agent/v1/bootstrap", {
        headers: { Authorization: "Bearer live-secret-token" },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain("live-secret-token");
  });
});
