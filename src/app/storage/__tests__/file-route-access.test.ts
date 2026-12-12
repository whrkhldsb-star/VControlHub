// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { encodeExpectedTeam, EXPECTED_TEAM_HEADER } from "@/lib/http/expected-team";
import { apiError } from "@/lib/http/api-error";
import { PATCH as changeEntry, DELETE as moveToBin } from "@/app/api/files/[id]/route";
import { POST as createFolder } from "@/app/api/files/folders/route";
import { DELETE as empty } from "@/app/api/files/recycle-bin/route";
import { POST as restore, DELETE as purge } from "@/app/api/files/recycle-bin/[id]/route";
import { POST as reindex } from "@/app/api/files/reindex/route";
import { POST as createNode } from "@/app/api/storage/nodes/route";
import { PATCH as updateNode, DELETE as deleteNode } from "@/app/api/storage/nodes/[id]/route";
import { POST as health } from "@/app/api/storage/nodes/[id]/health/route";
import { POST as pair } from "@/app/api/storage/nodes/[id]/pair/route";

const { authorize, write } = vi.hoisted(() => ({
  authorize: vi.fn(),
  write: vi.fn(() => { throw new Error("unexpected database access"); }),
}));
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: authorize }));
vi.mock("@/lib/db", () => ({ prisma: new Proxy({}, { get: write }) }));

const routes = [
  ["POST", "files/folders", createFolder, "storage:write"],
  ["PATCH", "files/id", changeEntry, "storage:write"],
  ["DELETE", "files/id", moveToBin, "storage:delete"],
  ["POST", "files/recycle-bin/id", restore, "storage:delete"],
  ["DELETE", "files/recycle-bin/id", purge, "storage:delete"],
  ["DELETE", "files/recycle-bin", empty, "storage:delete"],
  ["POST", "files/reindex", reindex, "storage:read"],
  ["POST", "storage/nodes", createNode, "storage:manage-node"],
  ["PATCH", "storage/nodes/id", updateNode, "storage:manage-node"],
  ["DELETE", "storage/nodes/id", deleteNode, "storage:manage-node"],
  ["POST", "storage/nodes/id/health", health, "storage:manage-node"],
  ["POST", "storage/nodes/id/pair", pair, "storage:manage-node"],
] as const;

beforeEach(() => { vi.clearAllMocks(); });

it.each(routes)("%s /api/%s checks permissions and the customer before accessing storage", async (method, path, handle, permission) => {
  const call = () => handle(new Request(`http://localhost/api/${path}`, {
    method,
    headers: { [EXPECTED_TEAM_HEADER]: encodeExpectedTeam("team-b") },
    body: "{}",
  }), { params: Promise.resolve({ id: "id" }) });

  authorize.mockResolvedValueOnce(apiError(403, "Permission revoked", "FORBIDDEN"));
  const denied = await call();
  expect(authorize).toHaveBeenCalledWith(permission);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: "Permission revoked" });

  authorize.mockResolvedValueOnce(apiError(401, "Sign in", "AUTH_REQUIRED"));
  expect((await call()).status).toBe(401);

  authorize.mockResolvedValueOnce({ session: { userId: "u", currentTeamId: "team-a" } });
  const stale = await call();
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "CONFLICT" });
  expect(write).not.toHaveBeenCalled();
});

it("redacts an unexpected authorization failure", async () => {
  authorize.mockRejectedValueOnce(new Error("Could not read session"));
  const response = await reindex(new Request("http://localhost/api/files/reindex", { method: "POST", body: "{}" }));
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain("Could not read session");
});
