import { describe, expect, it } from "vitest";

import { getServerTargetAvailability } from "@/lib/command/target-availability";

describe("getServerTargetAvailability", () => {
  const now = new Date("2026-08-09T05:00:00.000Z").getTime();

  it("blocks incomplete onboarding and a recent explicit offline probe", () => {
    expect(getServerTargetAvailability({ onboardingStatus: "DRAFT" }, now)).toEqual({ available: false, reason: "setup-incomplete" });
    expect(getServerTargetAvailability({
      onboardingStatus: "READY",
      latestMetric: { isOnline: false, createdAt: "2026-08-09T04:58:00.000Z" },
    }, now)).toEqual({ available: false, reason: "recently-offline" });
  });

  it("does not permanently block a node on a stale probe", () => {
    expect(getServerTargetAvailability({
      onboardingStatus: "READY",
      latestMetric: { isOnline: false, createdAt: "2026-08-09T04:30:00.000Z" },
    }, now)).toEqual({ available: true, reason: null });
  });

  it("uses a fresh Agent heartbeat even when the latest SSH probe is offline", () => {
    expect(getServerTargetAvailability({
      onboardingStatus: "READY",
      managementMode: "AGENT",
      agentLastSeenAt: "2026-08-09T04:59:30.000Z",
      hasSshCredential: false,
      latestMetric: { isOnline: false, createdAt: "2026-08-09T04:58:00.000Z" },
    }, now)).toEqual({ available: true, reason: null });
  });

  it("requires a fresh Agent for Windows operations even when OpenSSH storage is configured", () => {
    const server = { onboardingStatus: "READY", operatingSystem: "WINDOWS", hasSshCredential: true };
    expect(getServerTargetAvailability({ ...server, onboardingStatus: "NEEDS_ATTENTION", managementMode: "DIRECT" }, now))
      .toEqual({ available: false, reason: "windows-agent-required" });
    expect(getServerTargetAvailability({ ...server, managementMode: "AGENT" }, now))
      .toEqual({ available: false, reason: "windows-agent-offline" });
    expect(getServerTargetAvailability({ ...server, managementMode: "AGENT", agentLastSeenAt: new Date(now) }, now).available).toBe(true);
  });

  it("blocks an offline Agent-only node that has no SSH fallback", () => {
    expect(getServerTargetAvailability({
      onboardingStatus: "READY",
      managementMode: "AGENT",
      agentLastSeenAt: "2026-08-09T04:30:00.000Z",
      hasSshCredential: false,
      latestMetric: { isOnline: true, createdAt: "2026-08-09T04:59:00.000Z" },
    }, now)).toEqual({ available: false, reason: "recently-offline" });
  });
});
