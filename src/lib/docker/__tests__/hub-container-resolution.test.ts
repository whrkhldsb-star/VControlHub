import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t as serviceT } from "@/lib/i18n/service-translations";
import { findAddressedContainer, resolveHubHostTarget } from "@/lib/docker/self-protection";

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/* ── Docker self-protection ─────────────────────────────────────── */

describe("minor · the hub host acts only on a container its own list resolved", () => {
  const SELF = "a1b2c3d4e5f6" + "0".repeat(52);
  const OTHER = "a1b9" + "1".repeat(60);
  const containers: Array<{ Id: string; Names: string[]; Labels: Record<string, string> }> = [
    { Id: SELF, Names: ["/vcontrolhub-app-1"], Labels: { "com.docker.compose.project": "vcontrolhub" } },
    { Id: OTHER, Names: ["/shop-web-1"], Labels: {} },
  ];

  it("matches a full id, a name and a unique prefix of four characters or more", () => {
    expect(findAddressedContainer(containers, SELF)?.Id).toBe(SELF);
    expect(findAddressedContainer(containers, "/shop-web-1")?.Id).toBe(OTHER);
    expect(findAddressedContainer(containers, "a1b2")?.Id).toBe(SELF);
    expect(findAddressedContainer(containers, "A1B2C3D4E5F6")?.Id).toBe(SELF);
    // Too short for this lookup (the daemon would take it), or shared by two containers.
    for (const id of ["a", "a1", "a1b", "nothing"]) expect(findAddressedContainer(containers, id), id).toBeUndefined();
    expect(findAddressedContainer([...containers, { Id: "a1b2" + "f".repeat(60), Names: ["/twin"], Labels: {} }], "a1b2")).toBeUndefined();
  });

  it("refuses what the list does not resolve instead of leaving it to the daemon", () => {
    expect(resolveHubHostTarget(containers, "a1b2c3").Id).toBe(SELF);
    for (const id of ["a1b", "a", "ghost"]) {
      expect(() => resolveHubHostTarget(containers, id), id).toThrow(serviceT("backend.docker.hubTargetNotFound", { id }));
      try { resolveHubHostTarget(containers, id); } catch (error) { expect(error).toMatchObject({ status: 404 }); }
    }
    for (const locale of ["zh", "en"] as const) {
      expect(serviceT("backend.docker.hubTargetUnverified", locale)).not.toBe("backend.docker.hubTargetUnverified");
    }
  });
});
