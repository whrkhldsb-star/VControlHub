/**
 * Round 3B Tri-Model Adversarial Fixes (Gemini App/Security/API bundle) regression tests.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
import { __clearDingTalkReplayCacheForTest, __testDingTalkReplay } from "@/lib/itsm/service-inbound";
import { collectHostedActionServerIds } from "@/lib/ai/hosted-snapshot";
import { sanitizeStoredActionResult } from "@/lib/ai/hosted-outcome";
import { ExportTooLargeError, exportPermissions, withExportByteBudget } from "@/lib/system/export-collectors";

describe("Round 3B: Tri-model adversarial fixes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __clearDingTalkReplayCacheForTest();
  });

  it("P1 #2: DingTalk replay TTL covers +5m ahead clocks and fails closed when shared store throws", async () => {
    const rateLimitStoreMod = await import("@/lib/rate-limit-store");
    const capturedTtls: number[] = [];
    const okSpy = vi.spyOn(rateLimitStoreMod, "getRateLimitStore").mockReturnValue({
      claimReplayNonce: vi.fn(async (_key: string, ttlMs: number) => {
        capturedTtls.push(ttlMs);
        return true;
      }),
    } as unknown as ReturnType<typeof rateLimitStoreMod.getRateLimitStore>);

    const now = Date.now();
    const aheadTs = String(now + 5 * 60_000);
    const okRes = await __testDingTalkReplay.claim("conn-ahead", new Headers({ timestamp: aheadTs, sign: "sig-ahead" }));
    expect(okRes).toEqual({ ok: true });
    expect(capturedTtls[0]).toBeGreaterThanOrEqual(10 * 60_000);
    okSpy.mockRestore();

    // Shared store outage must fail closed (never silently degrade to per-pod memory).
    const failSpy = vi.spyOn(rateLimitStoreMod, "getRateLimitStore").mockReturnValue({
      claimReplayNonce: vi.fn(async () => {
        throw new Error("redis connection lost");
      }),
    } as unknown as ReturnType<typeof rateLimitStoreMod.getRateLimitStore>);
    const failRes = await __testDingTalkReplay.claim("conn-outage", new Headers({ timestamp: String(now), sign: "sig-outage" }));
    expect(failRes.ok).toBe(false);
    failSpy.mockRestore();
  });

  it("P1 #3: classifies mutating Windows network/remote commands as high while keeping read-only forms low", () => {
    for (const cmd of [
      "ipconfig /release",
      "ipconfig /release6",
      "ipconfig /renew",
      "ipconfig /flushdns",
      "ipconfig.exe /registerdns",
      "ipconfig /setclassid Ethernet foo",
      "systeminfo /s 10.0.0.5",
      "tasklist /s 10.0.0.5 /u admin /p secret",
      "hostname extra-arg",
    ]) {
      const res = classifyCommandRisk(cmd, "WINDOWS");
      expect(res.level, `expected high for: ${cmd}`).toBe("high");
    }

    for (const cmd of [
      "ipconfig",
      "ipconfig /all",
      "ipconfig /displaydns",
      "ipconfig /showclassid Ethernet",
      "ipconfig /allcompartments /all",
      "hostname",
      "ver",
      "systeminfo",
      "tasklist /svc",
      "Get-Service",
    ]) {
      const res = classifyCommandRisk(cmd, "WINDOWS");
      expect(res.level, `expected low for: ${cmd}`).toBe("low");
    }
  });

  it("P2 #3: does not mistake benign filenames like notes.envelope for .env while still catching real .env files", () => {
    expect(commandMentionsSensitivePath("cat 'notes.envelope'", "LINUX")).toBe(false);
    expect(commandMentionsSensitivePath("cat /tmp/my.envelope.txt", "LINUX")).toBe(false);
    expect(commandMentionsSensitivePath("cat(.env.production)", "LINUX")).toBe(true);
    expect(commandMentionsSensitivePath("docker run --env-file=.env alpine", "LINUX")).toBe(true);
    expect(commandMentionsSensitivePath("cat app.env", "LINUX")).toBe(true);
  });

  it("P2 #2: extracts list_servers IDs from stored results and strips revoked servers", () => {
    const rawResult = JSON.stringify({
      servers: [
        { id: "srv-a", name: "Alpha", host: "10.0.0.1", port: 22, username: "ops" },
        { id: "srv-b", name: "Beta", host: "10.0.0.2", port: 22, username: "ops" },
      ],
    });
    const ids = collectHostedActionServerIds({ serverId: null, params: "{}", result: rawResult });
    expect(ids).toEqual(["srv-a", "srv-b"]);

    const partial = JSON.parse(sanitizeStoredActionResult(rawResult, new Set(["srv-a"]))!);
    expect(partial.redacted).toBe(true);
    expect(partial.servers).toEqual([
      { id: "srv-a", name: "Alpha", host: "10.0.0.1", port: 22, username: "ops" },
    ]);

    const none = JSON.parse(sanitizeStoredActionResult(rawResult, new Set())!);
    expect(none.redacted).toBe(true);
    expect(none.servers).toBeUndefined();
  });

  it("P2 #10: aborts paginated system export as soon as cumulative bytes exceed budget", async () => {
    let fetchCalls = 0;
    const fakeDb = {
      permission: {
        findMany: vi.fn(async () => {
          fetchCalls += 1;
          return Array.from({ length: 500 }, (_, i) => ({
            id: `p-${fetchCalls}-${i}`,
            key: `perm:${fetchCalls}:${i}`,
            name: "X".repeat(64),
            description: "Y".repeat(64),
          }));
        }),
      },
    };
    await expect(
      withExportByteBudget(1024, () => exportPermissions(fakeDb as never)),
    ).rejects.toBeInstanceOf(ExportTooLargeError);
    expect(fetchCalls).toBe(1);
  });

  it("P2 #9 + Opus B UI note: atomic tx on VPS backup manual/retry routes and deployments page rollback status", () => {
    const triggerRoute = readFileSync("src/app/api/servers/[id]/vps-backup/records/route.ts", "utf8");
    expect(triggerRoute).toContain("prisma.$transaction(async (tx) =>");
    expect(triggerRoute).toMatch(/createVpsBackupRecord\([\s\S]*?,\s*tx,\s*\)/);
    expect(triggerRoute).toMatch(/enqueueJob\([\s\S]*?,\s*tx,\s*\)/);

    const retryRoute = readFileSync("src/app/api/servers/[id]/vps-backup/records/[recordId]/retry/route.ts", "utf8");
    expect(retryRoute).toContain("prisma.$transaction(async (tx) =>");
    expect(retryRoute).toMatch(/createVpsBackupRecord\([\s\S]*?,\s*tx,\s*\)/);
    expect(retryRoute).toMatch(/enqueueJob\([\s\S]*?,\s*tx,\s*\)/);

    const deploymentsPage = readFileSync("src/app/deployments/page.tsx", "utf8");
    expect(deploymentsPage).toContain("canRollbackSourceCommand(latestRun.commandRequest, latestRun.status)");
    expect(deploymentsPage).toContain("canRollbackSourceCommand(r.commandRequest, r.status)");
  });
});
