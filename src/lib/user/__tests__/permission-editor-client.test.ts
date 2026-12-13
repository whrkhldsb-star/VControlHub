import { expect, it, vi } from "vitest";
import { permissionChanges } from "../permission-editor-client";
import { apiRequest } from "@/lib/http/api-client";

const request = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", () => ({ apiRequest: request }));

it("submits the edited storage node and the version loaded by this editor", () => {
  const original = { storageNodeId: "node", canRead: true };
  const server = { serverId: "server", canRead: false };
  const baseline = { version: "read-version", user: { id: "u", storageAccess: [original], serverAccess: [server] } };
  expect(permissionChanges(baseline, {
    userId: "u", storageAccess: [], storageAccessScopeIds: ["node", "unchanged"],
    serverAccess: [server], serverAccessScopeIds: ["server", "inherits"],
  })).toEqual({ userId: "u", version: "read-version", storageAccess: [], storageAccessScopeIds: ["node"] });
});

it("submits the version and server changes from each editor's own snapshot", async () => {
  const url = "/api/users/permissions";
  const server = { serverId: "one", canRead: true };
  const initial = { version: "original", user: { id: "u", storageAccess: [], serverAccess: [server] } };
  const draft = { userId: "u", serverAccessScopeIds: ["one"], serverAccess: [] };
  const submit = (view: typeof initial) => apiRequest<{ version: string }>(url, {
    method: "PATCH", body: JSON.stringify(permissionChanges(view, draft)),
  });
  request.mockResolvedValue({ version: "committed" });
  const { version } = await submit(initial);
  const lastPatch = () => JSON.parse(request.mock.lastCall![1].body);
  const removal = { userId: "u", version: "original", serverAccess: [], serverAccessScopeIds: ["one"] };
  expect(lastPatch()).toEqual(removal);

  await submit({ version, user: { ...initial.user, serverAccess: [] } });
  expect(lastPatch()).toEqual({ userId: "u", version: "committed" });

  request.mockRejectedValueOnce(new Error("conflict"));
  await expect(submit(initial)).rejects.toThrow("conflict");
  expect(lastPatch()).toEqual(removal);
});
