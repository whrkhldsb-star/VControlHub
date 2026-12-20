import { describe, expect, it } from "vitest";

import { getServerTargetAvailability, operationTargetAvailability } from "@/lib/command/target-availability";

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

  it("blocks an offline Agent-only node that has no SSH fallback, naming the Agent rather than a probe", () => {
    // The latest probe says online: the node is refused because its Agent went quiet and nothing can take over.
    expect(getServerTargetAvailability({
      onboardingStatus: "READY",
      managementMode: "AGENT",
      agentLastSeenAt: "2026-08-09T04:30:00.000Z",
      hasSshCredential: false,
      latestMetric: { isOnline: true, createdAt: "2026-08-09T04:59:00.000Z" },
    }, now)).toEqual({ available: false, reason: "agent-offline" });
  });
});

describe("operationTargetAvailability", () => {
  const server = {
    operatingSystem: "LINUX", onboardingStatus: "READY", managementMode: "DIRECT", agentLastSeenAt: null,
    connectionType: "SSH_KEY", sshKeyId: "key", password: null, hostKeySha256: "SHA256:pinned", metricSnapshots: [],
  };

  it("offers a direct node only as dispatch accepts it: with a stored login and a pinned host key", () => {
    expect(operationTargetAvailability(server)).toEqual({ available: true, reason: null });
    expect(operationTargetAvailability({ ...server, hostKeySha256: null })).toEqual({ available: false, reason: "ssh-not-ready" });
    expect(operationTargetAvailability({ ...server, hostKeySha256: "  " })).toEqual({ available: false, reason: "ssh-not-ready" });
    expect(operationTargetAvailability({ ...server, sshKeyId: null })).toEqual({ available: false, reason: "ssh-not-ready" });
    expect(operationTargetAvailability({ ...server, connectionType: "PASSWORD" })).toEqual({ available: false, reason: "ssh-not-ready" });
    expect(operationTargetAvailability({ ...server, connectionType: "PASSWORD", password: "stored" })).toEqual({ available: true, reason: null });
  });

  it("still offers an unpinned node whose Agent is connected: the command goes through the Agent", () => {
    const agent = { ...server, managementMode: "AGENT", hostKeySha256: null, agentLastSeenAt: new Date() };
    expect(operationTargetAvailability(agent)).toEqual({ available: true, reason: null });
  });
});
