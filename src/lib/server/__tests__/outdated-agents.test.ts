import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamSession } from "@/lib/auth/team-scope";

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), pin: null as unknown }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findMany: mocks.findMany } } }));
vi.mock("../agent/native-release-pin", () => ({ get NATIVE_AGENT_PIN() { return mocks.pin; } }));

import { listOutdatedNativeAgents } from "../agent/outdated-agents";

const program = (arch: string) => ({ name: `vch-agent-windows-${arch}.exe`, size: 4096, sha256: "a".repeat(64) });
const admin: TeamSession = { userId: "u_admin", roles: ["admin"], currentTeamId: null };
const row = (id: string, agentVersion: string, seenSecondsAgo: number | null) => ({
  id, name: id, agentVersion, agentLastSeenAt: seenSecondsAgo === null ? null : new Date(Date.now() - seenSecondsAgo * 1_000),
});

describe("servers with an outdated native Agent", () => {
  beforeEach(() => {
    mocks.findMany.mockReset().mockResolvedValue([]);
    mocks.pin = { tag: "v0.2.10", windows: { amd64: program("amd64"), arm64: program("arm64") } };
  });

  it("names those whose build is older than the pinned one and says which are connected", async () => {
    mocks.findMany.mockResolvedValue([
      row("older", "vch-agent/0.2.9", 5), row("current", "vch-agent/0.2.10", 5), row("newer", "vch-agent/0.3.0", 5), row("silent", "vch-agent/0.2.1", 600), row("unseen", "vch-agent/0.2.1", null),
    ]);
    expect(await listOutdatedNativeAgents(admin)).toEqual({
      latest: "vch-agent/0.2.10",
      servers: [{ id: "older", name: "older", online: true }, { id: "silent", name: "silent", online: false }, { id: "unseen", name: "unseen", online: false }],
    });
  });

  it("looks only at servers the reader may change", async () => {
    await listOutdatedNativeAgents({ userId: "u_customer", roles: ["operator"], currentTeamId: "team_a" });
    const { where } = mocks.findMany.mock.calls[0]![0];
    expect(where).toMatchObject({ operatingSystem: "WINDOWS", managementMode: "AGENT", enabled: true });
    // A server the platform assigned to the customer is not theirs to update.
    expect(JSON.stringify(where.AND)).toContain('"origin":"CUSTOMER"');
    expect(JSON.stringify(where.AND)).toContain("team_a");
  });

  it("offers nothing while this hub pins no build", async () => {
    mocks.pin = null;
    expect(await listOutdatedNativeAgents(admin)).toBeNull();
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});
