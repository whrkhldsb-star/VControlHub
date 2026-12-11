/**
 * Round 3B Tri-Model Adversarial Fixes (Gemini App/Security/API bundle) regression tests.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { __clearDingTalkReplayCacheForTest } from "@/lib/itsm/service-inbound";

describe("Round 3B: Tri-model adversarial fixes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __clearDingTalkReplayCacheForTest();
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
