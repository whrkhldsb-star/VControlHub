// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  requirePermission: vi.fn(), listStorageNodes: vi.fn(), readableScope: vi.fn(), lock: vi.fn(), release: vi.fn(),
  indexTree: vi.fn(), indexNodes: vi.fn(),
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: m.requirePermission }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ tryAcquireAdvisoryLock: m.lock }));
vi.mock("@/lib/storage/service-nodes", () => ({ listStorageNodes: m.listStorageNodes }));
vi.mock("@/lib/storage/readable-scope", async (original) => ({
  ...await original<typeof import("@/lib/storage/readable-scope")>(),
  getReadableStorageScope: m.readableScope,
}));
vi.mock("@/lib/storage/recursive-index", () => ({ indexStorageTree: m.indexTree, indexStorageNodes: m.indexNodes }));

import { POST } from "@/app/api/files/reindex/route";

async function reindex(input: { nodeId?: string; path?: string }, status = 200) {
  const response = await POST(new Request("http://localhost/api/files/reindex", {
    method: "POST", body: JSON.stringify(input),
  }));
  expect(response.status).toBe(status);
  return response.json();
}

const session = { userId: "user", username: "owner", roles: ["operator"], currentTeamId: "team", permissions: ["storage:read"] };
const nodes = [{ id: "node_1", driver: "LOCAL" }, { id: "node_2", driver: "SFTP" }];
const complete = { directories: 3, created: 9, updated: 1, deleted: 0, errors: [], errorCount: 0, partial: false, reasons: [] };

/** S3-P1-6: the on-demand "index this folder and its subfolders" trigger behind search, media and folder shares. */
describe("POST /api/files/reindex", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.requirePermission.mockResolvedValue({ session });
    m.listStorageNodes.mockResolvedValue(nodes);
    m.readableScope.mockResolvedValue(null);
    m.lock.mockResolvedValue(m.release);
    m.indexTree.mockResolvedValue(complete);
    m.indexNodes.mockResolvedValue({ ...complete, nodes: 2 });
  });

  it("indexes the asked folder of the asked node, with read permission and within limits", async () => {
    const result = await reindex({ nodeId: "node_1", path: "/photos/2025/" });

    expect(m.requirePermission).toHaveBeenCalledWith("storage:read");
    expect(m.indexTree).toHaveBeenCalledWith(expect.objectContaining({
      node: nodes[0], relativePath: "photos/2025", session, readable: null,
      limits: expect.objectContaining({ maxDirectories: expect.any(Number), maxDepth: expect.any(Number), maxDurationMs: expect.any(Number) }),
    }));
    expect(result).toEqual({ ok: true, directories: 3, created: 9, updated: 1, deleted: 0, partial: false, reasons: [], errorCount: 0 });
    expect(m.release).toHaveBeenCalledTimes(1);
  });

  it("indexes every readable node when none is named", async () => {
    await reindex({});

    expect(m.indexNodes).toHaveBeenCalledWith(expect.objectContaining({ nodes, session, readable: null }));
    expect(m.indexTree).not.toHaveBeenCalled();
  });

  it("reports partial results without exposing backing paths or hostnames", async () => {
    m.indexTree.mockResolvedValueOnce({ ...complete, partial: true, reasons: ["directoryLimit", "errors"], errorCount: 2, errors: ["open /srv/private on db.internal", "Reading b failed"] });

    const result = await reindex({ nodeId: "node_1" });

    expect(result).toMatchObject({ ok: true, partial: true, reasons: ["directoryLimit", "errors"], errorCount: 2, firstError: expect.any(String) });
    expect(JSON.stringify(result)).not.toMatch(/srv|private|db\.internal/);
  });

  it("refuses a node the session cannot see, and a folder outside its grants, without listing anything", async () => {
    expect(await reindex({ nodeId: "other" }, 404)).toHaveProperty("error");

    m.readableScope.mockResolvedValue({ nodesWithoutGrants: [], grantRules: [{ storageNodeId: "node_1", pathPrefix: "team-a" }] });
    expect(await reindex({ nodeId: "node_1", path: "team-b" }, 404)).toHaveProperty("error");
    // A path needs its node; a path that climbs out is refused.
    expect(await reindex({ path: "docs" }, 404)).toHaveProperty("error");
    expect(await reindex({ nodeId: "node_1", path: "../etc" }, 400)).toHaveProperty("error");

    expect(m.lock).not.toHaveBeenCalled();
    expect(m.indexTree).not.toHaveBeenCalled();
    expect(m.indexNodes).not.toHaveBeenCalled();
  });

  it("runs one at a time per customer", async () => {
    m.lock.mockResolvedValueOnce(null);

    expect(await reindex({ nodeId: "node_1" }, 409)).toHaveProperty("error");
    expect(m.lock).toHaveBeenCalledWith("storage-reindex", "team");
    expect(m.indexTree).not.toHaveBeenCalled();
  });

  it("releases the lock and reports a failure instead of throwing", async () => {
    m.indexTree.mockRejectedValueOnce(new Error("open /srv/private on db.internal"));

    const result = await reindex({ nodeId: "node_1" }, 500);
    expect(result).toMatchObject({ code: "INTERNAL_ERROR", error: expect.any(String) });
    expect(JSON.stringify(result)).not.toMatch(/srv|private|db\.internal/);
    expect(m.release).toHaveBeenCalledTimes(1);
  });
});
