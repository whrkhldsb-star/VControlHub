// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Permission } from "@/lib/auth/rbac";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  listServerProfiles: vi.fn(),
  listStorageNodes: vi.fn(),
}));
vi.mock("@/lib/auth/require-session", () => ({ requireSession: mocks.requireSession }));
vi.mock("@/lib/server/service", () => ({ listServerProfiles: mocks.listServerProfiles }));
vi.mock("@/lib/storage/service", () => ({ listStorageNodes: mocks.listStorageNodes }));
vi.mock("server-only", () => ({}));

import { getStorageFormOptions } from "../actions-form-options";

function setPermissions(permissions: Permission[]) {
  mocks.requireSession.mockResolvedValue({
    userId: "customer", roles: [], currentTeamId: "team_1", permissions,
  });
}

describe("storage form options authorization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listServerProfiles.mockResolvedValue([]);
    mocks.listStorageNodes.mockResolvedValue([{ id: "node_1", name: "Files", driver: "LOCAL" }]);
  });

  it("rejects a query from a read-only account before loading options", async () => {
    setPermissions(["storage:read"]);
    await expect(getStorageFormOptions()).rejects.toThrow();
    expect(mocks.listStorageNodes).not.toHaveBeenCalled();
    expect(mocks.listServerProfiles).not.toHaveBeenCalled();
  });

  it.each(["storage:write", "storage:manage-node"] as const)("allows %s without exposing server profiles", async (permission) => {
    setPermissions([permission]);
    await expect(getStorageFormOptions()).resolves.toEqual({
      servers: [], nodes: [{ id: "node_1", name: "Files", driver: "LOCAL" }],
    });
    expect(mocks.listServerProfiles).not.toHaveBeenCalled();
    expect(mocks.listStorageNodes).toHaveBeenCalledWith(expect.objectContaining({ currentTeamId: "team_1" }), "write");
  });

  it("limits pairings to enabled same-team agents and hides inaccessible node bindings", async () => {
    setPermissions(["storage:manage-node", "server:read"]);
    const agent = { name: "Agent", host: "host", managementMode: "AGENT", teamId: "team_1", enabled: true };
    mocks.listServerProfiles.mockResolvedValue([
      { ...agent, id: "allowed", storageNode: { id: "node_1" } },
      { ...agent, id: "other", teamId: "team_2", storageNode: { id: "hidden" } },
      { ...agent, id: "disabled", enabled: false },
    ]);
    const options = await getStorageFormOptions();
    expect(options.servers).toEqual([
      { id: "allowed", name: "Agent", host: "host", canPairFileAgent: true, storageNodeId: "node_1" },
      { id: "other", name: "Agent", host: "host", canPairFileAgent: false, storageNodeId: null },
      { id: "disabled", name: "Agent", host: "host", canPairFileAgent: false, storageNodeId: null },
    ]);
    expect(mocks.listServerProfiles).toHaveBeenCalledWith(expect.objectContaining({ currentTeamId: "team_1" }));
  });
});
