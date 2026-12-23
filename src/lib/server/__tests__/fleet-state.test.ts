import { describe, expect, it } from "vitest";
import { countFleetStates, fleetStateOf, type FleetVerdictRow } from "../fleet-state";

const now = new Date("2026-12-23T10:00:00.000Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
// The sampler's five-minute cadence: a verdict stays current for three intervals (15 minutes).
const WINDOW_MS = 15 * 60_000;
const verdict = (over: Partial<FleetVerdictRow>): FleetVerdictRow => ({
  managementMode: "DIRECT", agentLastSeenAt: null, checkedAt: ago(60_000), online: true, offlineReason: null, intervalSeconds: 300, ...over,
});

describe("what an enabled server is now, from its stored verdict", () => {
  it("reads a reachable host as online, one that did not answer as offline and one that answered without a login as not manageable", () => {
    expect(fleetStateOf(verdict({}), now)).toBe("online");
    expect(fleetStateOf(verdict({ online: false, offlineReason: "unreachable" }), now)).toBe("offline");
    expect(fleetStateOf(verdict({ online: false, offlineReason: "collect_failed" }), now)).toBe("unmanageable");
  });

  it("says unchecked for a server never sampled and for a verdict older than its freshness window", () => {
    expect(fleetStateOf(verdict({ checkedAt: null, online: null }), now)).toBe("unchecked");
    expect(fleetStateOf(verdict({ online: false, offlineReason: "unreachable", checkedAt: ago(WINDOW_MS) }), now)).toBe("offline");
    expect(fleetStateOf(verdict({ online: false, offlineReason: "unreachable", checkedAt: ago(WINDOW_MS + 1) }), now)).toBe("unchecked");
    expect(fleetStateOf(verdict({ checkedAt: ago(WINDOW_MS + 1) }), now)).toBe("unchecked");
  });

  it("takes a current Agent heartbeat as online whatever the last verdict said", () => {
    expect(fleetStateOf(verdict({ managementMode: "AGENT", agentLastSeenAt: ago(30_000), online: false, offlineReason: "unreachable" }), now)).toBe("online");
    expect(fleetStateOf(verdict({ managementMode: "AGENT", agentLastSeenAt: ago(10 * 60_000), online: false, offlineReason: "collect_failed" }), now)).toBe("unmanageable");
  });

  it("counts every state, zero included", () => {
    expect(countFleetStates(["online", "offline", "offline", "unchecked"])).toEqual({ online: 1, offline: 2, unmanageable: 0, unchecked: 1 });
  });
});
